CREATE UNIQUE INDEX IF NOT EXISTS walkin_queue_active_customer_day_unique
ON walkin_queue (customer_id, operational_day)
WHERE customer_id IS NOT NULL AND status IN ('Waiting', 'In-Service');
