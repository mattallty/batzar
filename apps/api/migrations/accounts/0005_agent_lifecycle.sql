-- The lifecycle of a claimed Agent (ADR-0005): its Owner lists it, revokes it, changes its scope,
-- and attaches a new registration to it when its identity expires. Times are milliseconds since
-- the epoch.
--
-- `registration_id` is the one registration whose tokens the Agent accepts: the one claimed for
-- it, then the latest attached to it, which retires the one before. NULL in rows written before
-- this migration, whose Agent has had a single registration, so any registration that names it is
-- that one. The registration may be stored in the other Region: it is not a foreign key.
-- `identity_expires_at` is when that registration, and its identity assertion, expire; rows written
-- before this migration were claimed when they were created, for a year.
-- `last_active_at` is when the Agent last made an authenticated call, to the minute.
ALTER TABLE agents ADD COLUMN registration_id TEXT CHECK (registration_id GLOB 'reg_*');
ALTER TABLE agents ADD COLUMN identity_expires_at INTEGER;
ALTER TABLE agents ADD COLUMN last_active_at INTEGER;

UPDATE agents SET identity_expires_at = created_at + 31536000000 WHERE identity_expires_at IS NULL;
