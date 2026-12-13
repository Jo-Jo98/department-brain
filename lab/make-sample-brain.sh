#!/bin/sh
# Recreates the sample department brain: seven invented documents and one commit.
# All content is made up. It holds no real names, pay, customers or cases.
# Usage: sh make-sample-brain.sh <lab-folder>      (creates <lab-folder>/brain)
set -e
LAB="${1:?give the lab folder, for example ~/code/department-brain-lab}"
[ -e "$LAB/brain" ] && { echo "$LAB/brain already exists" >&2; exit 1; }
mkdir -p "$LAB/brain" && cd "$LAB/brain"
mkdir -p "$(dirname 'START-HERE.md')"
cat > 'START-HERE.md' <<'__DOC_END_1__'
# Start here

This folder is the sales department brain.

## Where things are

- Playbooks: `sales/playbooks/` (everyone in sales)
- Pricing rules: `sales/pricing/` (managers only)
- Account plans: `sales/accounts/` (managers only)
- HR records: `hr/` (HR only)
__DOC_END_1__
mkdir -p "$(dirname 'hr/disciplinary-cases.md')"
cat > 'hr/disciplinary-cases.md' <<'__DOC_END_2__'
# Disciplinary cases

## Open cases

Case codename WOMBATCASE concerns a named sales rep.
__DOC_END_2__
mkdir -p "$(dirname 'hr/salary-bands.md')"
cat > 'hr/salary-bands.md' <<'__DOC_END_3__'
# Salary bands

## Sales

Band codename QUOKKABAND: account executives earn 52k to 68k.

New starters read the [discovery call playbook](../sales/playbooks/discovery-call.md).
__DOC_END_3__
mkdir -p "$(dirname 'sales/accounts/acme-renewal.md')"
cat > 'sales/accounts/acme-renewal.md' <<'__DOC_END_4__'
# Acme renewal plan

## Risk

Acme is at risk of leaving. Internal codename MARMOSET. Renewal value is 180k.
__DOC_END_4__
mkdir -p "$(dirname 'sales/playbooks/discovery-call.md')"
cat > 'sales/playbooks/discovery-call.md' <<'__DOC_END_5__'
# Discovery call playbook

## Opening

Ask the customer to describe their current process before you present anything.

## Qualifying

Confirm budget, decision maker and timeline in the first call.

## Pricing questions

If the customer asks for a discount, follow the [discount policy](../pricing/discount-policy.md).
__DOC_END_5__
mkdir -p "$(dirname 'sales/playbooks/objection-handling.md')"
cat > 'sales/playbooks/objection-handling.md' <<'__DOC_END_6__'
# Objection handling

## Too expensive

Restate the value before you talk about price. See the [discovery call playbook](discovery-call.md).

## Not the right time

Agree a date for the next conversation before the call ends.
__DOC_END_6__
mkdir -p "$(dirname 'sales/pricing/discount-policy.md')"
cat > 'sales/pricing/discount-policy.md' <<'__DOC_END_7__'
# Discount policy

## Floor price

The lowest price any rep can offer is codenamed ZEBRAFLOOR. It is 41 percent below list.

## Approval

Discounts over 20 percent need the sales manager. Reps learn the basics in the [discovery call playbook](../playbooks/discovery-call.md).
__DOC_END_7__
git init --quiet -b main
git config user.name "Lab Fixture"
git config user.email "lab@example.invalid"
git add -A && git commit --quiet -m "Sample department brain for leak tests"
echo "sample brain created: $(git log --oneline | head -1)"
