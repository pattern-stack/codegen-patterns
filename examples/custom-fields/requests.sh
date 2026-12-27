#!/usr/bin/env bash
# Tags, a choice, a number and a date on a purchase, over HTTP. Needs curl and jq, and the app running.
#   API=http://localhost:3000 AUTH='x-api-key: …' WORKSPACE=<id> ./requests.sh
# Sent as AUTH says, in the workspace the header x-workspace names. It stops at the first answer it didn't expect.
set -euo pipefail
API=${API:-http://localhost:3000}

# ask <method> <path> <expected status> [body]: prints the answer.
ask() {
  local out status
  out=$(curl -sS -X "$1" "$API$2" -H "$AUTH" -H "x-workspace: $WORKSPACE" -H 'content-type: application/json' ${4+-d "$4"} -w '\n%{http_code}')
  status=${out##*$'\n'}
  [ "$status" = "$3" ] || { echo "$1 $2: expected $3, got $status: ${out%$'\n'*}" >&2; exit 1; }
  echo "${out%$'\n'*}"
}
field() { ask POST /field_definitions 201 "{\"entityType\":\"purchase\",\"key\":\"$1\",\"label\":\"$2\",\"type\":\"$3\"}" | jq -r .id; }
option() { ask POST /field_options 201 "{\"fieldId\":\"$1\",\"key\":\"$2\",\"label\":\"$3\",\"position\":$4}" > /dev/null; }

echo '# Four fields: a tag list, a choice, a number, a date'
tags=$(field tags Tags options)
option "$tags" food Food 1
option "$tags" travel Travel 2
paid=$(field paid_with 'Paid with' option)
option "$paid" card Card 1
option "$paid" cash Cash 2
field refund Refund number > /dev/null
field due_on 'Due on' date > /dev/null
ask GET /purchases/custom-fields 200 | jq -c '.[]'

echo '# A purchase with all four'
id=$(ask POST /purchases 201 '{ "shop": "Corner Bakery", "boughtOn": "2027-03-12", "amount": "18.40",
  "fields": { "tags": ["travel", "food"], "paid_with": "card", "refund": "2.50", "due_on": "2027-04-01" } }' | jq -r .id)
ask GET "/purchases/$id" 200 | jq -c .fields

echo '# Take the refund off and leave the rest'
ask PATCH "/purchases/$id" 200 '{ "fields": { "refund": null } }' | jq -c .fields

echo '# A tag nobody made, and a number that is none: both are named, and nothing is saved'
ask PATCH "/purchases/$id" 400 '{ "fields": { "tags": ["gifts"], "refund": "a lot" } }' | jq -c '.issues[]'

echo '# Make the tag first, then use it'
option "$tags" gifts Gifts 3
ask PATCH "/purchases/$id" 200 '{ "fields": { "tags": ["food", "gifts"] } }' | jq -c .fields

echo '# A list has them too'
ask GET /purchases 200 | jq -c '.items[] | { shop, fields }'
