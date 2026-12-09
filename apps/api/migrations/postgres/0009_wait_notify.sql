-- The wait on the server (ADR-0022, #172): a transaction that puts an item in an Inbox notifies
-- the channel `batzar_waits` on commit, and every process of the server, which listens there, wakes
-- the waits it holds of that recipient. An item awaits from its arrival, and again when it follows
-- a Lease to another Session of its Agent or comes back to it (ADR-0019), each time under a new
-- identifier; nothing else notifies, since PostgreSQL commits notifying transactions one at a
-- time. The payload names the recipient only (ADR-0001); one transaction that delivers several
-- items to it notifies once, since PostgreSQL folds identical notifications.
CREATE FUNCTION notify_inbox_item() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.handled_at IS NULL AND NEW.moved_at IS NULL
     AND (TG_OP = 'INSERT' OR NEW.id IS DISTINCT FROM OLD.id) THEN
    PERFORM pg_notify('batzar_waits', json_build_object('recipient', NEW.recipient_id)::text);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER inbox_item_awaits
  AFTER INSERT OR UPDATE OF id, handled_at, moved_at ON inbox_items
  FOR EACH ROW EXECUTE FUNCTION notify_inbox_item();
