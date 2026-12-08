import { encodeUploadFile } from "../upload-payload.ts";
import { getApplicationDataServices } from "./application-data.ts";
import { LocalRepository } from "./repository.ts";
import { SYSTEM_CONTEXT } from "./types.ts";
import {
  employeeDocumentIsCurrent,
  employeeDocumentUploadStatus,
} from "./employee-document-filing.ts";
import type {
  Employee,
  EmployeeDocument,
  ActorContext,
  FileMetadata,
  DocumentType,
} from "./types.ts";

const MAX_DOCUMENT_SIZE = 10 * 1024 * 1024;
const ALLOWED_DOCUMENT_TYPES = new Set(["application/pdf", "image/jpeg", "image/png"]);

// Document types that, in practice, are always issued with a printed/embossed document number -
// a passport, visa, work permit, national ID or driving licence without one is not a real document.
const DOCUMENT_NUMBER_REQUIRED_TYPES = new Set<DocumentType>([
  "passport",
  "visa",
  "work_permit",
  "national_id",
  "driving_licence",
]);

function assertValidDocumentMetadata(metadata: {
  type: DocumentType;
  documentNumber?: string | undefined;
  issueDate?: string | undefined;
  expiryDate?: string | undefined;
}): void {
  if (metadata.issueDate && metadata.expiryDate) {
    const issue = new Date(metadata.issueDate).getTime();
    const expiry = new Date(metadata.expiryDate).getTime();
    if (issue > expiry) {
      throw new Error("Issue date cannot be after the expiry date.");
    }
  }

  if (DOCUMENT_NUMBER_REQUIRED_TYPES.has(metadata.type) && !metadata.documentNumber?.trim()) {
    throw new Error(`A document number is required for ${metadata.type} documents.`);
  }
}

export class DocumentService {
  private documentRepo: LocalRepository<EmployeeDocument>;
  private employeeRepo: LocalRepository<Employee>;

  constructor() {
    const { storage, audit } = getApplicationDataServices();
    this.documentRepo = new LocalRepository<EmployeeDocument>(
      "employee_documents",
      storage,
      audit,
      { module: "core-hr", entityType: "employee_document" },
    );
    this.employeeRepo = new LocalRepository<Employee>("employees", storage, audit, {
      module: "core-hr",
      entityType: "employee",
    });
  }

  private async serverActor(context: ActorContext) {
    const users = getApplicationDataServices().storage.readCollection<{
      id: string;
      workspaceEmail?: string;
    }>("users");
    const actorEmail =
      context.actor.workspaceEmail ??
      users.find((user) => user.id === context.actor.userId)?.workspaceEmail;
    return {
      actorId: context.actor.userId,
      ...(actorEmail ? { actorEmail } : {}),
      activeRole: context.actor.activeRole ?? context.actor.roles[0] ?? "Employee",
    } as const;
  }

  async hydrateCompatibilityCache(context: ActorContext, canCommit = () => true): Promise<void> {
    if (typeof window === "undefined") return;
    const { getEmployeeDocumentsFn } =
      await import("../server-functions/core-hr-lifecycle.server.ts");
    const documents = await getEmployeeDocumentsFn({
      data: { actor: await this.serverActor(context) },
    });
    if (!canCommit()) return;
    const { storage } = getApplicationDataServices();
    const employees = storage.readCollection<Employee & { databaseId?: string }>("employees");
    const employeeIdMap = new Map(
      employees.filter((item) => item.databaseId).map((item) => [item.databaseId!, item.id]),
    );
    storage.writeCollection(
      "employee_documents",
      documents.map((document) => ({
        ...document,
        employeeId: employeeIdMap.get(document.employeeId) ?? document.employeeId,
        ...(document.assignedOwnerId
          ? {
              assignedOwnerId:
                employeeIdMap.get(document.assignedOwnerId) ?? document.assignedOwnerId,
            }
          : {}),
      })),
    );
  }

  private deny(action: string, employeeId: string, context: ActorContext, reason: string): never {
    getApplicationDataServices().audit.record({
      context,
      action: "access-denied",
      module: "core-hr",
      entityType: "employee_document",
      entityId: employeeId,
      reason: `${action}: ${reason}`,
      riskLevel: "High",
    });
    throw new Error(reason);
  }

  private assertCanManage(employeeId: string, context: ActorContext): void {
    const isSelf = context.actor.employeeId === employeeId;
    const isHrOrAdmin =
      context.actor.activeRole === "HR" || context.actor.activeRole === "Super Admin";
    if (!isSelf && !isHrOrAdmin) {
      this.deny(
        "manage document",
        employeeId,
        context,
        "You can upload or replace documents only for yourself, or while acting as HR or Super Admin.",
      );
    }
  }

  /** Trusted workflow-only repository access. User-facing code must use getDocuments. */
  getDocumentRepository(context: ActorContext) {
    if (context.actor.userId !== "system" || !context.actor.roles.includes("Super Admin")) {
      this.deny(
        "open raw document repository",
        context.actor.employeeId ?? context.actor.userId,
        context,
        "Raw document storage is reserved for trusted system workflows.",
      );
    }
    return this.documentRepo;
  }

  getDocuments(
    context: ActorContext,
    options: { includeArchived?: boolean } = {},
  ): EmployeeDocument[] {
    const repositoryOptions =
      options.includeArchived === undefined ? {} : { includeArchived: options.includeArchived };
    const employees = this.employeeRepo.list({ includeArchived: true });
    return this.documentRepo.list(repositoryOptions).filter((document) => {
      if (context.actor.activeRole === "HR" || context.actor.activeRole === "Super Admin") {
        return true;
      }
      if (context.actor.employeeId === document.employeeId) return true;
      if (document.type.startsWith("insurance_")) return false;
      const employee = employees.find((item) => item.id === document.employeeId);
      return (
        context.actor.activeRole === "Line Manager" &&
        employee?.lineManagerId === context.actor.employeeId &&
        document.visibility === "Public"
      );
    });
  }

  getDocumentById(
    documentId: string,
    context: ActorContext,
    options: { includeArchived?: boolean } = {},
  ): EmployeeDocument | null {
    const document = this.documentRepo.getById(documentId, options);
    if (!document) return null;
    const permitted = this.getDocuments(context, options).find((item) => item.id === documentId);
    if (!permitted) {
      this.deny(
        "view document record",
        document.employeeId,
        context,
        "You do not have permission to view this document.",
      );
    }
    return permitted;
  }

  getExpiringDocuments(context: ActorContext) {
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const thirtyDaysFromNow = new Date(now);
    thirtyDaysFromNow.setDate(thirtyDaysFromNow.getDate() + 30);

    return this.getDocuments(context).filter((doc) => {
      if (
        !doc.expiryDate ||
        doc.status === "Replaced" ||
        doc.status === "Rejected" ||
        doc.waiverReason
      ) {
        return false;
      }
      const expiry = new Date(doc.expiryDate);
      return expiry <= thirtyDaysFromNow;
    });
  }

  reconcileExpiryNotifications(context: ActorContext): number {
    const { storage, notifications } = getApplicationDataServices();
    let created = 0;

    // Using SYSTEM_CONTEXT here because we need to check across all employees.
    // Ensure this method is only called by trusted background or admin processes.
    const allExpiring = this.getExpiringDocuments(SYSTEM_CONTEXT);

    const existingKeys = new Set(
      notifications
        .list()
        .map((n) => n.deduplicationKey)
        .filter((key): key is string => Boolean(key)),
    );

    const users = storage
      .readCollection<{ id: string; employeeId: string; status: string; roles: string[] }>("users")
      .filter((u) => u.status === "Active");
    const hrUsers = users.filter((u) => u.roles.includes("HR") || u.roles.includes("Super Admin"));

    for (const doc of allExpiring) {
      // Find employee to notify them
      const employeeUser = users.find((u) => u.employeeId === doc.employeeId);

      if (employeeUser) {
        const employeeKey = `doc-expiry-employee-${doc.id}-${doc.expiryDate}`;
        if (!existingKeys.has(employeeKey)) {
          notifications.create(
            {
              recipientUserId: employeeUser.id,
              type: "Warning",
              title: "Document Expiring Soon",
              message: `Your ${doc.type.replace("_", " ")} is expiring on ${doc.expiryDate}. Please upload a renewal.`,
              priority: "High",
              status: "Unread",
              deduplicationKey: employeeKey,
              link: {
                entityType: "employee_document",
                entityId: doc.id,
                path: "/staff/me/profile?tab=documents",
              },
            },
            context,
          );
          existingKeys.add(employeeKey);
          created++;
        }
      }

      // Notify HR
      for (const hrUser of hrUsers) {
        const hrKey = `doc-expiry-hr-${hrUser.id}-${doc.id}-${doc.expiryDate}`;
        if (!existingKeys.has(hrKey)) {
          notifications.create(
            {
              recipientUserId: hrUser.id,
              type: "Warning",
              title: "Employee Document Expiring",
              message: `A ${doc.type.replace("_", " ")} for employee is expiring on ${doc.expiryDate}.`,
              priority: "Normal",
              status: "Unread",
              deduplicationKey: hrKey,
              link: {
                entityType: "employee_document",
                entityId: doc.id,
                path: "/staff/document-expiry",
              },
            },
            context,
          );
          existingKeys.add(hrKey);
          created++;
        }
      }
    }

    return created;
  }

  async uploadDocument(
    employeeId: string,
    fileBlob: Blob,
    filename: string,
    metadata: Omit<
      EmployeeDocument,
      | "id"
      | "createdAt"
      | "createdBy"
      | "updatedAt"
      | "updatedBy"
      | "recordVersion"
      | "archivedAt"
      | "status"
      | "fileId"
      | "employeeId"
    >,
    actorContext: ActorContext,
  ): Promise<EmployeeDocument> {
    this.assertCanManage(employeeId, actorContext);
    if (
      ["work_permit", "insurance_benefits"].includes(metadata.type) &&
      !["HR", "Super Admin"].includes(actorContext.actor.activeRole ?? "Employee")
    )
      throw new Error("Only HR can upload work permits and Tables of Benefits.");
    if (fileBlob.size === 0) throw new Error("The selected document is empty.");
    if (fileBlob.size > MAX_DOCUMENT_SIZE) throw new Error("Documents cannot exceed 10 MB.");
    if (!ALLOWED_DOCUMENT_TYPES.has(fileBlob.type)) {
      throw new Error("Documents must be PDF, JPG or PNG files.");
    }
    if (!metadata.requirementId && (metadata.type !== "visa" || metadata.documentNumber))
      assertValidDocumentMetadata(metadata);

    if (typeof window !== "undefined") {
      const { storage } = getApplicationDataServices();
      const employee = storage
        .readCollection<Employee & { databaseId?: string }>("employees")
        .find((item) => item.id === employeeId);
      const { uploadEmployeeDocumentFn } =
        await import("../server-functions/core-hr-lifecycle.server.ts");
      const documentId = await uploadEmployeeDocumentFn({
        data: {
          actor: await this.serverActor(actorContext),
          employeeId: employee?.databaseId ?? employeeId,
          type: metadata.type,
          requirementId: metadata.requirementId,
          answers: metadata.answers,
          ...(metadata.dependantId ? { dependantId: metadata.dependantId } : {}),
          ...(metadata.dependantDocumentKind
            ? { dependantDocumentKind: metadata.dependantDocumentKind }
            : {}),
          fileName: filename,
          mimeType: fileBlob.type as "application/pdf" | "image/jpeg" | "image/png",
          bytes: await encodeUploadFile(fileBlob),
          ...(metadata.documentNumber ? { documentNumber: metadata.documentNumber } : {}),
          ...(metadata.issueDate ? { issueDate: metadata.issueDate } : {}),
          ...(metadata.expiryDate ? { expiryDate: metadata.expiryDate } : {}),
          ...(metadata.issuingAuthority ? { issuingAuthority: metadata.issuingAuthority } : {}),
          ...(metadata.issuingCountry ? { issuingCountry: metadata.issuingCountry } : {}),
          ...(metadata.notes ? { notes: metadata.notes } : {}),
          visibility: metadata.visibility,
        },
      });
      await this.hydrateCompatibilityCache(actorContext);
      const created = this.documentRepo.getById(documentId);
      if (!created) throw new Error("The document was saved but could not be reloaded.");
      return created;
    }

    const { files } = getApplicationDataServices();

    // 1. Save file blob to IndexedDB
    const fileRecord = await files.save(
      {
        blob: fileBlob,
        name: filename,
        owner: { entityType: "employee", entityId: employeeId },
      },
      actorContext,
    );

    // 2. Save document metadata
    const initialStatus = employeeDocumentUploadStatus({
      employeeId,
      actorEmployeeId: actorContext.actor.employeeId,
      actorIsHr: actorContext.actor.activeRole === "HR",
      dependantId: metadata.dependantId,
    });

    try {
      return this.documentRepo.create(
        {
          employeeId,
          fileId: fileRecord.id,
          status: initialStatus,
          ...metadata,
          ...(metadata.type.startsWith("insurance_") ? { visibility: "Restricted" as const } : {}),
        },
        actorContext,
      );
    } catch (error) {
      await files.delete(fileRecord.id, {
        actor: actorContext.actor,
        reason: "Removed file after document record creation failed",
      });
      throw error;
    }
  }

  async replaceDocument(
    oldDocumentId: string,
    fileBlob: Blob,
    filename: string,
    metadata: Omit<
      EmployeeDocument,
      | "id"
      | "createdAt"
      | "createdBy"
      | "updatedAt"
      | "updatedBy"
      | "recordVersion"
      | "archivedAt"
      | "status"
      | "fileId"
      | "employeeId"
    >,
    actorContext: ActorContext,
  ): Promise<EmployeeDocument> {
    const oldDoc = this.documentRepo.getById(oldDocumentId);
    if (!oldDoc) throw new Error("Document to replace not found.");
    this.assertCanManage(oldDoc.employeeId, actorContext);
    if (oldDoc.status === "Replaced") throw new Error("This version has already been replaced.");
    const oldIsCurrent = employeeDocumentIsCurrent(oldDoc.status);
    const targetId = oldIsCurrent ? oldDoc.id : (oldDoc.replacesDocumentId ?? oldDoc.id);
    const target = this.documentRepo.getById(targetId);
    if (
      !target ||
      target.archivedAt ||
      (target.status === "Replaced" && target.replacedById !== oldDoc.id)
    )
      throw new Error("A newer document version exists. Refresh and revise the current version.");
    if (
      this.documentRepo
        .list()
        .some(
          (doc) =>
            doc.replacesDocumentId === targetId &&
            doc.status === "Pending Verification" &&
            doc.id !== oldDoc.id,
        )
    )
      throw new Error(
        "A replacement is already awaiting HR review. Update that pending version instead.",
      );

    if (typeof window !== "undefined") {
      if (fileBlob.size === 0 || fileBlob.size > MAX_DOCUMENT_SIZE)
        throw new Error("Replacement documents must be between 1 byte and 10 MB.");
      if (!ALLOWED_DOCUMENT_TYPES.has(fileBlob.type))
        throw new Error("Documents must be PDF, JPG or PNG files.");
      if (!metadata.requirementId && (metadata.type !== "visa" || metadata.documentNumber))
        assertValidDocumentMetadata(metadata);
      const { replaceEmployeeDocumentFn } =
        await import("../server-functions/core-hr-lifecycle.server.ts");
      const replacementId = await replaceEmployeeDocumentFn({
        data: {
          actor: await this.serverActor(actorContext),
          documentId: oldDocumentId,
          answers: metadata.answers,
          fileName: filename,
          mimeType: fileBlob.type as "application/pdf" | "image/jpeg" | "image/png",
          bytes: await encodeUploadFile(fileBlob),
          reason: actorContext.reason || "Replaced employee document",
          ...(metadata.documentNumber ? { documentNumber: metadata.documentNumber } : {}),
          ...(metadata.issueDate ? { issueDate: metadata.issueDate } : {}),
          ...(metadata.expiryDate ? { expiryDate: metadata.expiryDate } : {}),
          ...(metadata.issuingAuthority ? { issuingAuthority: metadata.issuingAuthority } : {}),
          ...(metadata.issuingCountry ? { issuingCountry: metadata.issuingCountry } : {}),
          ...(metadata.notes ? { notes: metadata.notes } : {}),
          visibility: metadata.visibility,
        },
      });
      await this.hydrateCompatibilityCache(actorContext);
      const replacement = this.documentRepo.getById(replacementId);
      if (!replacement) throw new Error("The replacement was saved but could not be reloaded.");
      return replacement;
    }

    // Keep the approved version current until HR verifies its replacement.
    const { storage, files } = getApplicationDataServices();
    const snapshot = storage.exportState();
    let newDoc: EmployeeDocument | undefined;
    try {
      // Upload new document
      newDoc = await this.uploadDocument(
        oldDoc.employeeId,
        fileBlob,
        filename,
        { ...metadata, replacesDocumentId: targetId },
        actorContext,
      );

      // Update old document status to replaced and link it
      if (!oldIsCurrent || newDoc.status === "On file")
        this.documentRepo.update(
          oldDoc.id,
          {
            status: "Replaced",
            replacedById: newDoc.id,
          },
          actorContext,
        );
      if (target.id !== oldDoc.id && (target.status === "Replaced" || newDoc.status === "On file"))
        this.documentRepo.update(
          target.id,
          { status: "Replaced", replacedById: newDoc.id },
          actorContext,
        );

      return newDoc;
    } catch (err) {
      storage.replaceState(snapshot);
      // The new document's record is reverted by the snapshot restore above, but its file blob
      // lives outside storage's snapshot scope - it must be deleted explicitly, or it becomes an
      // orphaned file with no document record pointing to it.
      if (newDoc) await files.delete(newDoc.fileId, actorContext);
      throw new Error(
        `Failed to replace document: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  verifyDocument(documentId: string, actorContext: ActorContext) {
    const doc = this.documentRepo.getById(documentId);
    if (!doc || doc.status !== "Pending Verification")
      throw new Error("Document is not pending verification");
    if (actorContext.actor.activeRole !== "HR") {
      this.deny("verify document", doc.employeeId, actorContext, "Only HR can verify documents.");
    }
    if (actorContext.actor.employeeId === doc.employeeId) {
      this.deny(
        "verify document",
        doc.employeeId,
        actorContext,
        "You cannot verify your own document.",
      );
    }

    if (doc.replacesDocumentId) {
      const previous = this.documentRepo.getById(doc.replacesDocumentId);
      if (
        !previous ||
        previous.archivedAt ||
        previous.employeeId !== doc.employeeId ||
        (previous.status === "Replaced" && previous.replacedById !== doc.id)
      )
        throw new Error(
          "The previous document changed. Refresh before reviewing this replacement.",
        );
      this.documentRepo.update(
        previous.id,
        { status: "Replaced", replacedById: doc.id },
        actorContext,
      );
    }
    this.documentRepo.update(documentId, { status: "Valid" }, actorContext);
  }

  async verifyDocumentAsync(
    documentId: string,
    actorContext: ActorContext,
    details?: {
      profileIdentity?: import("./profile-edit-policy.ts").VerifiedProfileIdentity;
      answers?: Record<string, string>;
      documentNumber?: string;
      issueDate?: string;
      expiryDate?: string;
      issuingAuthority?: string;
      issuingCountry?: string;
      notes?: string;
      visibility?: "Public" | "Restricted";
    },
  ): Promise<void> {
    const { decideEmployeeDocumentFn } =
      await import("../server-functions/core-hr-lifecycle.server.ts");
    await decideEmployeeDocumentFn({
      data: {
        actor: await this.serverActor(actorContext),
        documentId,
        decision: "verify",
        ...details,
      },
    });
    await this.hydrateCompatibilityCache(actorContext);
    const { EmployeeService } = await import("./employee-service.ts");
    await new EmployeeService().hydrateCompatibilityCache(actorContext);
  }

  rejectDocument(documentId: string, reason: string, actorContext: ActorContext) {
    const doc = this.documentRepo.getById(documentId);
    if (!doc || doc.status !== "Pending Verification")
      throw new Error("Document is not pending verification");
    if (actorContext.actor.activeRole !== "HR") {
      this.deny("reject document", doc.employeeId, actorContext, "Only HR can reject documents.");
    }
    if (actorContext.actor.employeeId === doc.employeeId) {
      this.deny(
        "reject document",
        doc.employeeId,
        actorContext,
        "You cannot reject your own document.",
      );
    }
    if (!reason || reason.trim().length < 3) throw new Error("Rejection reason is required");

    this.documentRepo.update(
      documentId,
      {
        status: "Rejected",
        rejectionReason: reason,
      },
      actorContext,
    );
  }

  async rejectDocumentAsync(
    documentId: string,
    reason: string,
    actorContext: ActorContext,
  ): Promise<void> {
    const { decideEmployeeDocumentFn } =
      await import("../server-functions/core-hr-lifecycle.server.ts");
    await decideEmployeeDocumentFn({
      data: {
        actor: await this.serverActor(actorContext),
        documentId,
        decision: "reject",
        reason,
      },
    });
    await this.hydrateCompatibilityCache(actorContext);
  }

  async downloadFile(
    fileId: string,
    actorContext: ActorContext,
  ): Promise<{ blob: Blob; metadata: FileMetadata }> {
    if (typeof window !== "undefined") {
      const { readEmployeeDocumentFn } =
        await import("../server-functions/core-hr-lifecycle.server.ts");
      const result = await readEmployeeDocumentFn({
        data: {
          actor: await this.serverActor(actorContext),
          fileId,
          reason: actorContext.reason || "Opened employee document",
        },
      });
      return {
        blob: new Blob([Uint8Array.from(result.bytes)], { type: result.metadata.mimeType }),
        metadata: result.metadata,
      };
    }
    const { files } = getApplicationDataServices();
    const document = this.documentRepo.list().find((item) => item.fileId === fileId);
    if (!document) throw new Error("Document record not found");
    const employee = this.employeeRepo.getById(document.employeeId, { includeArchived: true });
    const isSelf = actorContext.actor.employeeId === document.employeeId;
    const isHrOrAdmin =
      actorContext.actor.activeRole === "HR" || actorContext.actor.activeRole === "Super Admin";
    const isDirectManager =
      actorContext.actor.activeRole === "Line Manager" &&
      actorContext.actor.employeeId !== undefined &&
      employee?.lineManagerId === actorContext.actor.employeeId;
    if (!isSelf && !isHrOrAdmin && !(isDirectManager && document.visibility === "Public")) {
      this.deny(
        "access document file",
        document.employeeId,
        actorContext,
        "You do not have permission to access this document.",
      );
    }
    const metadata = await files.getMetadata(fileId);
    const blob = await files.getBlob(fileId);

    if (!metadata || !blob) throw new Error("File not found");
    getApplicationDataServices().audit.record({
      context: actorContext,
      action: actorContext.reason?.toLowerCase().includes("download") ? "download" : "view",
      module: "core-hr",
      entityType: "employee_document",
      entityId: document.id,
      after: { fileId, employeeId: document.employeeId, type: document.type },
      reason: actorContext.reason || "Document accessed",
      riskLevel: document.visibility === "Restricted" ? "Medium" : "Low",
    });
    return { blob, metadata };
  }
}
