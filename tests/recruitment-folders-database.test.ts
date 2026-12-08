import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import { closeDatabaseConnection } from "../src/lib/db/client.ts";
import {
  createShortlistFolder,
  getShortlistFolderOverview,
  listShortlistFolders,
  markCandidateViewed,
  setPoolCandidateFolderMembership,
} from "../src/lib/db/repositories/recruitment-folders.repository.server.ts";
import {
  addPoolCandidateToVacancy,
  listVacanciesForPoolCandidate,
} from "../src/lib/db/repositories/recruitment-pool-actions.repository.server.ts";
import { listRecruitmentReadSnapshot } from "../src/lib/db/repositories/recruitment-read.repository.server.ts";
import {
  shortlistCandidateApplicationInDatabase,
  unshortlistCandidateApplicationInDatabase,
} from "../src/lib/db/repositories/recruitment-screening.repository.server.ts";

const databaseUrl = process.env["VIA_HR_TEST_DATABASE_URL"]?.trim();
if (databaseUrl) process.env["DATABASE_URL"] = databaseUrl;

test(
  "recruitment folders preserve application stages, isolate tenants and persist first views",
  { skip: !databaseUrl },
  async () => {
    assert.match(new URL(databaseUrl!).pathname, /(test|scratch)/i);
    const sql = postgres(databaseUrl!, { max: 2, prepare: false });
    const [
      org,
      otherOrg,
      manager,
      department,
      position,
      location,
      grade,
      type,
      vacancy,
      anotherVacancy,
      candidate,
      cv,
      application,
      anotherApplication,
    ] = Array.from({ length: 14 }, () => randomUUID()) as [
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const hr = { userId: manager, activeRole: "HR" as const, displayName: "Recruitment test HR" };
    try {
      for (const id of [org, otherOrg]) {
        await sql`INSERT INTO organisations (id, name, slug, created_by, updated_by)
        VALUES (${id}, 'Recruitment folders test', ${`folders-${id}`}, ${manager}, ${manager})`;
      }
      for (const [table, id, name] of [
        ["departments", department, "Design"],
        ["positions", position, "Engineer"],
        ["locations", location, "Office"],
        ["grades", grade, "Grade A"],
        ["employment_types", type, "Full-time"],
      ] as const) {
        await sql`INSERT INTO ${sql(table)} (id, organisation_id, name, code, created_by, updated_by) VALUES (${id}, ${org}, ${name}, ${name}, ${manager}, ${manager})`;
      }
      for (const [id, title] of [
        [vacancy, "Structural Engineer"],
        [anotherVacancy, "Civil Engineer"],
      ] as const) {
        await sql`INSERT INTO vacancies (id,organisation_id,title,department_id,location_id,position_id,grade_id,employment_type_id,status,summary,responsibilities,requirements,hiring_reason,education,minimum_experience,skills,created_by,updated_by)
        VALUES (${id},${org},${title},${department},${location},${position},${grade},${type},'Open','Test role','[]','[]','New role','Degree','2 years','{"required":[],"preferred":[]}',${manager},${manager})`;
      }
      await sql`INSERT INTO candidates (id, organisation_id, first_name, last_name, email, phone, location, stage, created_by, updated_by)
      VALUES (${candidate},${org},'Test','Candidate','applicant@example.test','5550101','Muscat','Applied',${manager},${manager})`;
      await sql`INSERT INTO recruitment_documents (id,organisation_id,name,mime_type,size,owner_entity_type,owner_entity_id,created_by,updated_by)
      VALUES (${cv},${org},'Test.pdf','application/pdf',100,'candidate',${candidate},${manager},${manager})`;
      for (const [id, role, reference] of [
        [application, vacancy, "TEST-001"],
        [anotherApplication, anotherVacancy, "TEST-002"],
      ] as const) {
        await sql`INSERT INTO candidate_applications (id,organisation_id,reference_id,candidate_id,vacancy_id,status,cv_file_id,notice_period,source,consent_given,consented_at,created_by,updated_by)
        VALUES (${id},${org},${reference},${candidate},${role},'New',${cv},'30 days','HR Upload',true,now(),${manager},${manager})`;
      }
      const folder = await createShortlistFolder(org, " Project A ", hr);
      const finalists = await createShortlistFolder(org, "Finalists", hr);
      const unrelated = await createShortlistFolder(otherOrg, "Project A", hr);
      assert.deepEqual(await listShortlistFolders(org, hr), [finalists, folder]);
      assert.deepEqual(await getShortlistFolderOverview(org, hr, unrelated.id), {
        folders: [
          { ...finalists, applicationCount: 0, poolCount: 0 },
          { ...folder, applicationCount: 0, poolCount: 0 },
        ],
        selectedFolder: null,
        applications: [],
        poolCandidates: [],
      });
      await assert.rejects(createShortlistFolder(org, "project a", hr), /already exists/);
      await assert.rejects(listShortlistFolders(org, { ...hr, activeRole: "Employee" }), /Only HR/);
      await assert.rejects(
        getShortlistFolderOverview(org, { ...hr, activeRole: "Employee" }, folder.id),
        /Only HR/,
      );
      await assert.rejects(
        shortlistCandidateApplicationInDatabase(org, vacancy, candidate, hr, unrelated.id),
        /no longer available/,
      );
      await assert.rejects(
        sql`UPDATE candidate_applications SET shortlist_folder_id=${unrelated.id} WHERE id=${application}`,
        /foreign key/,
      );

      await shortlistCandidateApplicationInDatabase(org, vacancy, candidate, hr, folder.id);
      let snapshot = await listRecruitmentReadSnapshot(org);
      assert.equal(
        snapshot.applications.find((row) => row.id === application)?.shortlistFolderId,
        folder.id,
      );
      assert.equal(
        snapshot.applications.find((row) => row.id === anotherApplication)?.status,
        "New",
      );
      assert.equal(
        snapshot.applications.find((row) => row.id === anotherApplication)?.shortlistFolderId,
        undefined,
      );
      await shortlistCandidateApplicationInDatabase(org, vacancy, candidate, hr, finalists.id);
      snapshot = await listRecruitmentReadSnapshot(org);
      assert.equal(
        snapshot.applications.find((row) => row.id === application)?.status,
        "Shortlisted",
      );
      assert.equal(
        snapshot.applications.find((row) => row.id === application)?.shortlistFolderId,
        finalists.id,
      );
      await unshortlistCandidateApplicationInDatabase(org, vacancy, candidate, hr);
      snapshot = await listRecruitmentReadSnapshot(org);
      assert.equal(snapshot.applications.find((row) => row.id === application)?.status, "New");
      assert.equal(
        snapshot.applications.find((row) => row.id === application)?.shortlistFolderId,
        undefined,
      );

      await markCandidateViewed(otherOrg, candidate, hr);
      await markCandidateViewed(org, candidate, hr, randomUUID());
      assert.equal(
        (await listRecruitmentReadSnapshot(org)).candidates[0]?.firstViewedAt,
        undefined,
      );
      await Promise.all([
        markCandidateViewed(org, candidate, hr, application),
        markCandidateViewed(org, candidate, hr),
      ]);
      const firstView = (await listRecruitmentReadSnapshot(org)).candidates[0]?.firstViewedAt;
      assert.ok(firstView);
      await markCandidateViewed(org, candidate, hr);
      assert.equal(
        (await listRecruitmentReadSnapshot(org)).candidates[0]?.firstViewedAt,
        firstView,
      );
      await shortlistCandidateApplicationInDatabase(org, vacancy, candidate, hr, folder.id);
      await shortlistCandidateApplicationInDatabase(org, anotherVacancy, candidate, hr, folder.id);
      const overview = await getShortlistFolderOverview(org, hr, folder.id);
      assert.deepEqual(overview.selectedFolder, { ...folder, applicationCount: 2, poolCount: 0 });
      assert.deepEqual(
        overview.applications.map(({ vacancyTitle, viewed }) => [vacancyTitle, viewed]),
        [
          ["Civil Engineer", true],
          ["Structural Engineer", true],
        ],
      );
      const sourced = randomUUID();
      const sourcedCv = randomUUID();
      await sql`INSERT INTO candidates (id,organisation_id,first_name,last_name,email,phone,location,stage,created_by,updated_by)
        VALUES (${sourced},${org},'Sourced','Candidate','sourced@example.test','5550102','Muscat','Sourced',${manager},${manager})`;
      await sql`INSERT INTO recruitment_documents (id,organisation_id,name,mime_type,size,owner_entity_type,owner_entity_id,created_by,updated_by)
        VALUES (${sourcedCv},${org},'Original.pdf','application/pdf',100,'candidate',${sourced},${manager},${manager})`;
      await sql`UPDATE candidates SET cv_file_id=${sourcedCv} WHERE id=${sourced}`;
      const bookmark = { candidateId: sourced, folderId: folder.id, action: "save" } as const;
      await assert.rejects(
        setPoolCandidateFolderMembership(otherOrg, bookmark, hr),
        /no longer available/,
      );
      await Promise.all([
        setPoolCandidateFolderMembership(org, bookmark, hr),
        setPoolCandidateFolderMembership(org, bookmark, hr),
      ]);
      assert.equal(
        (await sql`SELECT stage FROM candidates WHERE id=${sourced}`)[0]?.stage,
        "Sourced",
      );
      assert.equal(
        (
          await sql`SELECT count(*)::int AS count FROM candidate_applications WHERE candidate_id=${sourced}`
        )[0]?.count,
        0,
      );
      assert.deepEqual(
        (await getShortlistFolderOverview(org, hr, folder.id)).poolCandidates.map(
          (row) => row.candidateId,
        ),
        [sourced],
      );
      assert.match(
        (await listVacanciesForPoolCandidate(org, sourced, hr)).reason ?? "",
        /consent/i,
      );
      await assert.rejects(
        addPoolCandidateToVacancy(org, { vacancyId: vacancy, candidateId: sourced }, hr),
        /consent/i,
      );
      await sql`UPDATE candidates SET consent_status='Confirmed', consent_updated_at=now() WHERE id=${sourced}`;
      await assert.rejects(
        addPoolCandidateToVacancy(otherOrg, { vacancyId: vacancy, candidateId: sourced }, hr),
        /no longer open/i,
      );
      const outcomes = await Promise.all(
        [1, 2].map(() =>
          addPoolCandidateToVacancy(org, { vacancyId: vacancy, candidateId: sourced }, hr),
        ),
      );
      assert.equal(outcomes.filter((outcome) => !outcome.alreadyAdded).length, 1);
      assert.equal(outcomes[0]?.applicationId, outcomes[1]?.applicationId);
      const [addedApp] =
        await sql`SELECT source,status,cv_file_id,shortlist_folder_id FROM candidate_applications WHERE candidate_id=${sourced}`;
      assert.deepEqual(addedApp, {
        source: "Candidate Pool",
        status: "New",
        cv_file_id: sourcedCv,
        shortlist_folder_id: null,
      });
      assert.equal(
        (await listVacanciesForPoolCandidate(org, sourced, hr)).vacancies.find(
          (option) => option.id === vacancy,
        )?.existingApplicationId,
        outcomes[0]?.applicationId,
      );
      await shortlistCandidateApplicationInDatabase(org, vacancy, sourced, hr, folder.id);
      assert.equal((await getShortlistFolderOverview(org, hr, folder.id)).poolCandidates.length, 0);
      await unshortlistCandidateApplicationInDatabase(org, vacancy, sourced, hr);
      assert.equal((await getShortlistFolderOverview(org, hr, folder.id)).poolCandidates.length, 1);
      await setPoolCandidateFolderMembership(org, { ...bookmark, action: "remove" }, hr);
      assert.equal((await getShortlistFolderOverview(org, hr, folder.id)).poolCandidates.length, 0);
      assert.equal(
        (
          await sql`SELECT count(*)::int AS count FROM candidate_applications WHERE candidate_id=${sourced}`
        )[0]?.count,
        1,
      );
      assert.equal(
        (
          await sql`SELECT count(*)::int AS count FROM audit_events WHERE organisation_id=${org} AND entity_id=${candidate} AND action='first-view'`
        )[0]?.count,
        1,
      );
    } finally {
      await sql.end();
      await closeDatabaseConnection();
    }
  },
);
