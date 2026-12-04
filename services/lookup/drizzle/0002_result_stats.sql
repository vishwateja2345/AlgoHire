CREATE TABLE "result_revision_stats" (
	"exam_id" text NOT NULL,
	"revision" integer NOT NULL,
	"candidates" integer NOT NULL,
	"stats" jsonb NOT NULL,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "result_revision_stats_exam_id_revision_pk" PRIMARY KEY("exam_id","revision"),
	CONSTRAINT "result_revision_stats_candidates_ck" CHECK ("result_revision_stats"."candidates" >= 0)
);
--> statement-breakpoint
ALTER TABLE "result_revision_stats" ADD CONSTRAINT "result_revision_stats_revision_fk" FOREIGN KEY ("exam_id","revision") REFERENCES "public"."result_revisions"("exam_id","revision") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint

-- Statistics may only describe a READY revision, and exactly the rows it holds: they are derived from those rows, never invented.
CREATE FUNCTION lookup_result_revision_stats_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE rv result_revisions%ROWTYPE;
BEGIN
  SELECT * INTO rv FROM result_revisions WHERE exam_id = NEW.exam_id AND revision = NEW.revision;
  IF rv.status IS DISTINCT FROM 'READY' OR rv.received <> NEW.candidates THEN
    RAISE EXCEPTION 'statistics of revision %/% must describe exactly the % rows of a READY revision (status %, received %)',
      NEW.exam_id, NEW.revision, NEW.candidates, rv.status, rv.received USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER lookup_result_revision_stats_guard BEFORE INSERT OR UPDATE ON result_revision_stats
  FOR EACH ROW EXECUTE FUNCTION lookup_result_revision_stats_guard();