\set ON_ERROR_STOP on
\pset pager off

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '25s';

DO $publish$
DECLARE
  org_id uuid;
  hr_employee uuid;
  department_id uuid;
  grade_id uuid;
  location_id uuid;
  employment_id uuid;
  position_id uuid;
  vacancy_id uuid;
  previous_status text;
  actual_slug text;
  system_actor constant uuid := '00000000-0000-0000-0000-000000000000';
  job_title constant text := 'Senior Process Engineer';
  expected_slug constant text := 'senior-process-engineer';
  audit_reason constant text := 'User requested publication of the Senior Process Engineer vacancy.';
  descr constant text := 'VIA International Engineering Consultancy is looking for a Senior Process Engineer to lead the design and technical review of water and wastewater treatment systems. You will work with multidisciplinary teams from concept through detailed design and support construction and commissioning. The job location and contract type will be confirmed. Until the country is confirmed, select "Not sure" for work authorisation. Apply online using the form on this page.';
  education_requirement constant text := 'A degree in Chemical, Process, Environmental Engineering, or a related discipline.';
  experience_requirement constant text := 'Experience leading process design for water or wastewater treatment projects.';
  duties constant jsonb := jsonb_build_array(
    'Select treatment processes and develop design calculations, process flow diagrams, and equipment specifications.',
    'Coordinate process design with civil, mechanical, electrical, and instrumentation teams.',
    'Review technical submissions, resolve design queries, and support commissioning and performance testing.',
    'Mentor engineers and communicate design decisions to clients and project teams.'
  );
  criteria constant jsonb := jsonb_build_array(education_requirement, experience_requirement);
  requirements_text constant jsonb := criteria || jsonb_build_array(
    'Ability to translate design requirements into clear calculations, drawings, and specifications.',
    'Strong technical writing, coordination, and communication skills.'
  );
BEGIN
  SELECT id INTO STRICT org_id FROM organisations
  WHERE name='VIA International' AND is_active AND archived_at IS NULL;
  PERFORM pg_advisory_xact_lock(hashtextextended('vacancy-public-slug:' || org_id::text, 0));

  SELECT v.id, v.status::text INTO vacancy_id, previous_status FROM vacancies v
  WHERE v.organisation_id=org_id AND v.public_slug=expected_slug AND v.title=job_title AND v.archived_at IS NULL;
  IF vacancy_id IS NOT NULL AND previous_status='Open' THEN
    RAISE NOTICE 'Advert already open: /jobs/%', expected_slug;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM vacancies v WHERE v.organisation_id=org_id AND (
    v.public_slug=expected_slug OR (v.archived_at IS NULL AND v.title ~* 'senior[[:space:]]+process[[:space:]]+engineer')
  )) THEN
    RAISE EXCEPTION 'Related Senior Process Engineer record found. No duplicate created.';
  END IF;

  SELECT DISTINCT e.id INTO STRICT hr_employee FROM employees e
  JOIN users u ON u.employee_id=e.id AND u.organisation_id=org_id
  JOIN user_roles ur ON ur.user_id=u.id AND ur.organisation_id=org_id
  JOIN roles r ON r.id=ur.role_id AND r.code='HR' AND r.archived_at IS NULL
  WHERE e.organisation_id=org_id AND lower(e.work_email)='hr@via-int.com' AND lower(u.workspace_email)='hr@via-int.com'
    AND e.status='Active' AND u.status='Active' AND e.archived_at IS NULL AND u.archived_at IS NULL;
  SELECT id INTO STRICT department_id FROM departments WHERE organisation_id=org_id AND name='Engineering' AND is_active AND archived_at IS NULL;
  SELECT id INTO STRICT grade_id FROM grades WHERE organisation_id=org_id AND name='Engineers' AND is_active AND archived_at IS NULL;
  SELECT id INTO STRICT location_id FROM locations WHERE organisation_id=org_id AND name='To be confirmed' AND is_active AND NOT is_clock_in_site AND archived_at IS NULL;
  SELECT id INTO STRICT employment_id FROM employment_types WHERE organisation_id=org_id AND name='To be confirmed' AND is_active AND archived_at IS NULL;
  SELECT p.id INTO position_id FROM positions p WHERE p.organisation_id=org_id AND lower(p.name)=lower(job_title) AND p.is_active AND p.archived_at IS NULL;
  IF position_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM positions p WHERE p.organisation_id=org_id AND lower(p.name)=lower(job_title)) THEN
      RAISE EXCEPTION 'Review the existing inactive position before publishing.';
    END IF;
    INSERT INTO positions (organisation_id,name,department_id,created_by,updated_by)
    VALUES (org_id,job_title,department_id,system_actor,system_actor) RETURNING id INTO position_id;
    INSERT INTO audit_events (organisation_id,actor_user_id,actor_display_name,active_role,actor_roles,action,module,entity_type,entity_id,after_summary,reason,risk_level)
    VALUES (org_id,system_actor,'VIA vacancy publication','System',ARRAY['System'],'create','settings','position',position_id,jsonb_build_object('name',job_title),audit_reason,'Medium');
  END IF;

  INSERT INTO vacancies (organisation_id,title,department_id,location_id,position_id,grade_id,employment_type_id,assigned_owner_id,
    status,summary,responsibilities,requirements,mandatory_criteria,headcount,applicant_count,salary_visible_to_public,
    hiring_reason,education,minimum_experience,skills,certifications,languages,screening_questions,notes,
    accepts_internal_applications,accepts_employee_referrals,created_by,updated_by)
  VALUES (org_id,job_title,department_id,location_id,position_id,grade_id,employment_id,hr_employee,
    'Open',descr,duties,requirements_text,criteria,1,0,false,'Water and wastewater engineering recruitment',
    education_requirement,experience_requirement,jsonb_build_object('required',criteria,'preferred','[]'::jsonb),'[]','[]','[]','',true,true,system_actor,system_actor)
  RETURNING id, public_slug INTO vacancy_id, actual_slug;
  IF actual_slug IS DISTINCT FROM expected_slug THEN RAISE EXCEPTION 'Unexpected public URL; refusing to publish.'; END IF;
  INSERT INTO vacancy_versions (organisation_id,vacancy_id,version_number,responsibilities,requirements,mandatory_criteria,created_by)
  VALUES (org_id,vacancy_id,1,duties,requirements_text,criteria,system_actor);
  INSERT INTO audit_events (organisation_id,actor_user_id,actor_display_name,active_role,actor_roles,action,module,entity_type,entity_id,after_summary,reason,risk_level)
  VALUES (org_id,system_actor,'VIA vacancy publication','System',ARRAY['System'],'publish','recruitment','vacancy',vacancy_id,
    jsonb_build_object('title',job_title,'publicSlug',actual_slug,'status','Open','location','To be confirmed','employmentType','To be confirmed'),audit_reason,'High');
END;
$publish$;

SELECT title, status, public_slug FROM vacancies v JOIN organisations o ON o.id=v.organisation_id
WHERE o.name='VIA International' AND v.public_slug='senior-process-engineer' AND v.archived_at IS NULL;

\if :apply
COMMIT;
\else
ROLLBACK;
\endif
