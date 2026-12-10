-- The Maintainers of a Project change after its creation (issue #97): the position in the
-- Project's order at which they last changed, so that a reader going on from a cursor before it
-- learns of the change. 0 while they are those the Project was made with.
ALTER TABLE project_records ADD COLUMN maintainers_position integer NOT NULL DEFAULT 0;
