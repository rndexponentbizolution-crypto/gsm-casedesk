# Pilot plan

A small group of field agents and back-office staff use CaseDesk for real PIN resets, to decide whether to open it to everyone. Text in **[brackets]** is for the pilot owner to fill in. Numbers marked *proposed* are starting points for MTN and the pilot owner to agree, not existing commitments.

| | |
| --- | --- |
| Pilot owner (makes the daily and final decisions) | **[name]** |
| MTN approver | **[name]** |
| Technical lead (deployments, rollback) | **[name]** |
| Supervisors | **[names, at least 2]** |
| Administrators | **[names, at least 2: nobody can reset their own authenticator]** |
| Rehearsal / pilot / decision dates | **[date] / [date] to [date] / [date]** |

## Two rules
1. **Staging is for the rehearsal only, with made-up data.** The pilot handles real customers, so it runs on the production platform ([PRODUCTION.md](PRODUCTION.md)), after MTN's approval and the penetration test.
2. **Use a WhatsApp number only pilot field agents know.** CaseDesk warns any number not on its allowlist, then blocks it at the 3rd message. Moving the existing support number over would block everyone outside the pilot. The current process keeps running on the current number throughout.

## Scope
- **In:** PIN resets from start to finish, including escalations (with escalation email) and requests for missing documents.
- **Out:** every other query type. The bot already redirects those to email; the pilot only checks that it does.
- **Size** *(proposed)*: 2 supervisors, 4 back-office staff, 20 field agents from 2 regions in week 1, up to 50 in week 2. Each region should include busy and quiet stores.
- **Length** *(proposed)*: 10 working days, **[hours]** Lusaka time. The 5-minute clock runs day and night; tell field agents not to use the pilot number outside these hours.
- **Fallback for field agents:** the current number, at any time, for any reason.

## Before it starts
All of these are required.

| Check | Who | Done |
| --- | --- | --- |
| MTN security, privacy and compliance approval recorded, covering the pilot data, hosting country and retention periods | MTN approver | [ ] |
| Penetration test done; no critical or high finding open | Technical lead | [ ] |
| Production deployed, PRODUCTION.md checklist complete | Technical lead | [ ] |
| Backup restored successfully on the production setup, including a sample of attachments | Technical lead | [ ] |
| Pilot WhatsApp number live with Meta; `META_WABA_ID` set; a follow-up template approved | Technical lead | [ ] |
| Escalation email: test message received, and the receiving team knows what it is and what to do | Pilot owner | [ ] |
| `ALERT_WEBHOOK_URL` and an outside check of `/health` set; a test alert seen | Technical lead | [ ] |
| Rehearsal passed (below) | Supervisors | [ ] |
| Staff accounts created, each person signed in with their authenticator | Administrator | [ ] |
| Capacity agreed and set for each back-office person (the default is 20 open tickets, high for a 5-minute target; the API supports changing it but no screen does yet) | Technical lead | [ ] |
| Pilot field agents imported (CSV, preview first) and checked against their real WhatsApp numbers | Administrator | [ ] |
| Staff and field agents briefed; field agents told where their messages and photos go | Pilot owner | [ ] |
| Baseline recorded: how the current process performs on the measures below | Pilot owner | [ ] |
| Wording settled: the automatic acknowledgement promises **3 minutes**, CaseDesk's target is **5** | Pilot owner | [ ] |

## Rehearsal
On staging, with Meta's test number (which only reaches phones listed in the Meta app), made-up customers and test documents. Staff do the work themselves; one person plays the field agent. Allow half a day.

| # | Do this | Expect | Pass |
| --- | --- | --- | --- |
| 1 | Field agent sends "Hi", chooses PIN reset, sends number and photos | Acknowledged at once; assigned to an available person | [ ] |
| 2 | Work it and send "Successful PIN reset" | Field agent receives it; ticket resolved | [ ] |
| 3 | Ask for a missing NRC; field agent sends it | Same ticket continues | [ ] |
| 4 | Escalate above K5,000 | 24-hour deadline; email arrives with no NRC, no files and no full numbers | [ ] |
| 5 | Choose another query type | Redirected to email | [ ] |
| 6 | Everyone Away, then one person Available | Ticket waits, alert after a minute, then assigned in about 10 seconds | [ ] |
| 7 | Leave a PIN reset untouched | Alert before 5 minutes, another when missed | [ ] |
| 8 | Two people change one case at once | The second is told it changed; nothing is lost | [ ] |
| 9 | Supervisor reassigns a ticket | The previous person can no longer open it | [ ] |
| 10 | Unregistered phone sends 3 messages | Two warnings, then blocked and shown under Field agents; unblock works | [ ] |
| 11 | Send the EICAR test file (agree this first; WhatsApp may refuse it) | Refused, never downloadable. If WhatsApp stops it, upload it as staff instead | [ ] |
| 12 | Reply more than 24 hours after the field agent's last message | Only approved templates offered; one arrives | [ ] |
| 13 | Administrator resets an authenticator | The person signs in with a new one | [ ] |
| 14 | Deactivate a test member of staff holding tickets | Sign-in stops; tickets return to the queue | [ ] |
| 15 | Export the daily log | Matches the tickets worked | [ ] |
| 16 | Rollback drill (below), timed | Sending stops; field agents switch to the fallback | [ ] |

Any failure is fixed and that test repeated before the pilot.

## Timetable *(proposed)*

| When | What |
| --- | --- |
| Week -2 | Approvals, accounts, Meta number, baseline |
| Week -1 | Rehearsal, training (staff 2 hours, field agents 30 minutes), go/no-go |
| Day 1 | 5 field agents; technical lead on hand all day |
| Days 2-5 | All 20, if day 1 had no stop condition |
| Day 5 | Review: widen, hold or stop |
| Days 6-10 | Up to 50 |
| Week 3 | Interviews, report, decision |

**Every pilot day.** *Start:* `/health` says live, nothing outstanding in Operations, enough people Available. *During:* a supervisor watches alerts and Operations. *End:* export the daily log, reconcile it against the MTN system (every reset performed has a ticket and the reverse), note the Reports figures, 15-minute review. The daily log holds customer numbers and NRCs: keep it only where MTN approves.

## Measures
Reports show totals since the start, not a date range, so write the figures down each evening; the difference is that day's result.

| Measure | Target *(proposed)* | Source |
| --- | --- | --- |
| PIN resets actioned within 5 minutes | 90% | Reports, with the checks below |
| Wrong customer reset, or reset without the required checks | 0 | Daily reconciliation, plus 10 cases a day reviewed by a supervisor |
| Resets with no ticket, or tickets marked done with no reset | 0 | Daily reconciliation |
| Staff messages that failed | Under 1% | Reports (bot messages are not counted: check Operations too) |
| Registered field agents blocked by mistake | 0 | Field agents |
| Escalation emails not sent | 0 left unresolved | Operations |
| Platform available in pilot hours | 99.5% | Outside `/health` check |
| Audit trail intact | Every day | Alerts; `audit:verify` at the end |
| Staff and field agents who prefer it to today's process | 75% | Short survey, day 5 and day 10 |

**Read the 5-minute figure carefully:**
- It only counts tickets someone has actioned. Add those still open past the deadline (`slaBreachedOpen` in the summary export; it includes late escalations, so take those out) to the total.
- Closing, rejecting or escalating counts as actioned, and an escalation gets a new deadline. Report the share *successfully reset* separately, from the outcomes.
- If staff send a second outcome on a ticket, the later time is used. For disputed cases use the ticket's audit history.
- The clock starts when the field agent has sent the customer's details, but "average first response" and "average resolution" start at their first message, menu included.
- Waiting for documents does not stop the clock.

## Stop conditions
The pilot owner or any supervisor may stop it. Stop at once for:
- customer data seen by, or sent to, anyone who should not have it
- a reset for the wrong customer caused by CaseDesk
- an audit trail alert
- messages lost, or delivered to the wrong person
- CaseDesk or WhatsApp unavailable for 30 minutes in pilot hours *(proposed)*
- fewer than 70% within 5 minutes for two days running *(proposed)*

### How to stop
1. Tell field agents to use the current number. Use the contact list kept **outside** CaseDesk.
2. Finish open tickets by the current process: list them from All tickets or, if CaseDesk is down, from the last daily log.
3. To stop sending, set `SIMULATION_ENABLED=true` and redeploy. Staff must stop replying in CaseDesk: replies would be recorded but not sent.
4. For a suspected data breach, also deactivate affected accounts, keep logs and databases untouched, and call MTN's security contact **[name, phone]**.
5. Before returning to live, deal with queued messages under Operations: anything still queued when live mode returns is sent, however old.

## Problems during the pilot

| Severity | Example | Response *(proposed)* |
| --- | --- | --- |
| 1 | A stop condition | Stop now, technical lead called |
| 2 | Work blocked for some people | Within 1 hour |
| 3 | Workaround exists | Next day |
| 4 | Suggestion | After the pilot |

Log each with time, ticket reference and what happened. Never put customer numbers, NRCs or photos in the log or in chat. Only severity 1 and 2 fixes are deployed during the pilot: outside pilot hours, after a backup, with the automatic tests passing.

## Afterwards
**Go** if every zero target held, no severity 1 or 2 problem is open, and the other targets were met or the shortfall is explained and accepted. **Extend** if only the speed or satisfaction targets missed and the cause is known. **Stop** otherwise. The pilot owner writes the report; the MTN approver signs the decision.

- *Go:* import the full allowlist and check it **before** announcing the number; add field agents region by region; set capacity and staffing from the pilot's busiest hour.
- *Stop:* deactivate pilot accounts, export what MTN must keep, then delete the rest under the agreed retention periods.
