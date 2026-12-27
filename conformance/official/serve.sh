#!/bin/sh
# Starts the installed opencode the way `thinkite serve` starts: with a known port and password, and
# going on with what the last server left. Only the service does the latter, and it takes the password from a file.
printf '{"password":"%s"}' "$OPENCODE_SERVER_PASSWORD" > "$OPENCODE_CONFIG_DIR/service.json"
exec "$1" serve --service --port "$2"
