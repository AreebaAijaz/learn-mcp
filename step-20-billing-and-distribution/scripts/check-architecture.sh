#!/usr/bin/env bash
# Architecture check for learn-mcp-step-20 (ARCHITECTURE.md, rules R1 to R7).
#
# Searches the source for each boundary in ARCHITECTURE.md and FAILS, naming
# the rule, the file and the line, when it finds the thing outside the files
# the rule allows. It also fails, rather than passing quietly, if a folder it
# must search is missing, a file it needs is missing, or a search itself errors.
#
# Usage: bash scripts/check-architecture.sh [step folder]   (default: this script's step)
# Exit code: 0 all rules hold, 1 a rule is broken, 2 the check could not run.
#
# WHAT IT CANNOT CATCH (it reads text, it does not understand code):
#   - A boundary crossed indirectly: a re-export, a dynamic import(), an alias
#     such as `const e = env; e.BETTER_AUTH_SECRET`, or a string built in pieces.
#   - Whether code inside an allowed file is correct (db.ts may still set the
#     wrong company; the row-level security and cross-tenant tests cover that).
#   - Tool input schemas built from shared fragments, or a schema whose const
#     is misleadingly named ...Output (R5 trusts the name). test/tool-schemas
#     checks the real tools/list at run time.
#   - Anything in scripts/ or test/, which are not part of the Worker and may
#     use the driver and the owner's connection string on purpose.
#   - Rules that need a human: a good tool description, the right annotations.
# A comment that mentions a forbidden pattern counts as a hit for R1, R2 and R6;
# reword the comment rather than weakening the rule.

set -u

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$ROOT" || { echo "ARCHITECTURE CHECK ERROR: cannot enter $ROOT"; exit 2; }

failures=0
error() { echo "ARCHITECTURE CHECK ERROR: $*"; exit 2; }
fail() { echo "FAIL [$1] $2:$3  $4"; failures=$((failures + 1)); }

for dir in src widgets; do
  [ -d "$dir" ] || error "folder '$dir' is missing in $ROOT"
done
for file in src/db.ts src/tenant.ts src/settings.ts src/user-state.ts src/event-hub.ts src/usage.ts src/auth-instance.ts src/confirm.ts src/stripe.ts; do
  [ -f "$file" ] || error "file '$file' is missing (a rule names it as the allowed place)"
done
ls src/*.ts > /dev/null 2>&1 || error "no TypeScript files in src/"

# search RULE PATTERN ALLOWED_FILES_REGEX DESCRIPTION DIRS...
# Fails the rule for every match outside the allowed files. grep exits 1 for
# "no match" (fine) and 2 for an error (the check could not run).
search() {
  local rule="$1" pattern="$2" allowed="$3" what="$4"
  shift 4
  local out rc
  out=$(grep -rnE --include='*.ts' --include='*.tsx' "$pattern" "$@")
  rc=$?
  [ "$rc" -le 1 ] || error "grep failed (exit $rc) for rule $rule"
  [ -z "$out" ] && return 0
  while IFS= read -r hit; do
    local file="${hit%%:*}" rest="${hit#*:}"
    local line="${rest%%:*}"
    if [ -n "$allowed" ] && [[ "$file" =~ $allowed ]]; then continue; fi
    fail "$rule" "$file" "$line" "$what"
  done <<< "$out"
}

# R1: only src/db.ts imports the Postgres driver.
search R1 "(from[[:space:]]+['\"]pg['\"]|require\(['\"]pg['\"]\)|import\(['\"]pg['\"]\))" '^src/db\.ts$' \
  "imports the Postgres driver (pg); only src/db.ts may, through forTenant()" src widgets

# R2: only src/db.ts opens, ends or rolls back a transaction, or sets the tenant
# (app.tenant_id) or, from step 20, the webhook's one billing lookup (app.billing_lookup).
# A SAVEPOINT inside forTenant's transaction (ROLLBACK TO SAVEPOINT, in the
# import consumer) is allowed: it neither opens nor ends the transaction.
search R2 "(['\"\`](BEGIN|COMMIT|START TRANSACTION)\b|['\"\`]ROLLBACK([[:space:]]*['\"\`;]|[[:space:]]+(WORK|TRANSACTION))|set_config\([[:space:]]*'app\.(tenant_id|billing_lookup)')" '^src/db\.ts$' \
  "opens a transaction or sets app.tenant_id/app.billing_lookup; only src/db.ts may" src

# R3: Durable Object stubs only in their own modules, named only by the tenant helpers.
search R3 "\.(getByName|idFromName|newUniqueId)\(" '^src/(user-state|event-hub|usage)\.ts$' \
  "gets a Durable Object stub; only userStateFor()/eventHubFor()/usageMeterFor() may" src
out=$(grep -nE "\.(getByName|idFromName)\(" src/user-state.ts src/event-hub.ts src/usage.ts); rc=$?
[ "$rc" -le 1 ] || error "grep failed (exit $rc) for rule R3"
if [ -n "$out" ]; then
  while IFS= read -r hit; do
    file="${hit%%:*}"; rest="${hit#*:}"; line="${rest%%:*}"
    [[ "$hit" =~ (getByName|idFromName)\((tenantObjectName|companyObjectName)\( ]] ||
      fail R3 "$file" "$line" "names a Durable Object without tenantObjectName()/companyObjectName()"
  done <<< "$out"
fi

# R4: KV only in src/settings.ts, keys only from tenantKey(); "org:" names only in src/tenant.ts.
search R4 "env\.SETTINGS\b" '^src/settings\.ts$' "uses the KV binding; only src/settings.ts may, with tenantKey()" src
search R4 "(\`org:\\\$\{|['\"]org:['\"][[:space:]]*\+)" '^src/tenant\.ts$' \
  "builds an org:... name by hand; use the tenant helpers in src/tenant.ts" src
grep -qE "tenantKey\(" src/settings.ts; rc=$?
[ "$rc" -le 1 ] || error "grep failed (exit $rc) for rule R4"
[ "$rc" -eq 0 ] || fail R4 src/settings.ts 1 "no longer builds its KV keys with tenantKey()"

# R5: no tool input schema has a company or user field. A key named
# orgId/userId/companyId/... with a zod value is allowed only inside a const
# whose name ends in Output, Payload or Envelope (optionally ...Schema).
# Plain POSIX awk (no gawk extensions), so it runs the same on mawk in CI.
out=$(awk '
  FNR == 1 { name = "" }
  match($0, /const[ \t]+[A-Za-z0-9_]+[ \t]*=/) { name = substr($0, RSTART, RLENGTH); sub(/const[ \t]+/, "", name); sub(/[ \t]*=$/, "", name) }
  /(^|[^A-Za-z0-9_])(orgId|org_id|organizationId|companyId|company_id|userId|user_id|tenantId|tenant_id)[ \t]*:[ \t]*z\./ {
    if (name !~ /(Output|Payload|Envelope)(Schema)?$/) print FILENAME ":" FNR ":" name
  }
' src/*.ts); rc=$?
[ "$rc" -eq 0 ] || error "awk failed (exit $rc) for rule R5"
if [ -n "$out" ]; then
  while IFS= read -r hit; do
    file="${hit%%:*}"; rest="${hit#*:}"; line="${rest%%:*}"
    fail R5 "$file" "$line" "a schema ('${rest#*:}') has a company or user field; tools take them from the token only"
  done <<< "$out"
fi

# R6: secrets are read from env only in the files that need them.
search R6 "env\.[A-Z0-9_]*(SECRET|SECRET_KEY|TOKEN|PASSWORD|API_KEY|DATABASE_URL)\b" '^src/(auth-instance|confirm|stripe)\.ts$' \
  "reads a secret from env; only src/auth-instance.ts, src/confirm.ts and src/stripe.ts may" src widgets

# R7: widgets run in the client's browser: no server modules, no driver, no Worker APIs.
search R7 "(from[[:space:]]+['\"](\.\./src/|cloudflare:|pg['\"]|agents)|import\(['\"]\.\./src/)" '' \
  "a widget imports server code; widgets get data only from tool results" widgets

if [ "$failures" -gt 0 ]; then
  echo "Architecture check FAILED: $failures crossing(s). See ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: R1 to R7 hold in src/ and widgets/."
