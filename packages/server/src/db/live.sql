-- What is known of an answer before it is stored, see `session/live.rs`. Nothing of it is ever written to the disk.
-- `call` is empty for the text.
PRAGMA temp_store = MEMORY;
CREATE TEMP TABLE live (message TEXT, call TEXT, data TEXT NOT NULL, PRIMARY KEY (message, call));
