# Guided start and readiness

Guided start prepares a request in four stages: Start your way, First useful task,
Review access and cost, and Run and reopen. Full Setup retains the existing
advanced capability checklist and links to Settings and Apps.

BYOK does not require an Aiden Cloud account; provider inference charges still
apply. Local model processing does not mean every network feature is disabled.
Managed availability, account status and plan details come from the existing
Plans & billing surface. Choosing a setup link does not grant permissions,
change a model, buy a plan or run a task.

The request and uploaded attachment references are saved in Aiden's local daemon
database, scoped to the workspace and conversation. Continue with this request returns to
the ordinary composer; review and send
the request explicitly. Reopen answers and artifacts through their conversation.
Finishing setup does not establish that a task succeeded.

Guided and Full Setup steps, the pending request, attachment references and the
conversation mode restore from that database after a new browser session or
process restart. The UI reports loading, saving or an unconfirmed save. Conflicting
edits from another window require reconciliation; stale changes cannot overwrite
the current revision. Unavailable selected files must be removed and selected again.
Existing browser drafts are not silently submitted. Provider credentials, OAuth
callbacks, approvals, installations and payments are never part of this record.
Submitting consumes the saved draft in the same database transaction as normal Job
admission. Reopening reads the actual conversation/Job result; it does not submit again.

Readiness labels distinguish permission, sign-in, prerequisites, degraded and
unavailable states. A healthy provider is not automatically ready for a task.
Refresh clears the old observation while checking; failure offers Recheck. These
labels explain backend observations and never authorize execution or spending.
Credential configuration, authentication, model compatibility, readiness and the
last provider test are distinct. A model inventory is not an inference test; changing
the selected model or credential invalidates affected observations. A provider test
is not a completed customer task. Optional capability failures do not block unrelated tasks.

Development prerequisite discovery checks only named executables on PATH and the
registered Visual Studio MSBuild installation. It does not scan projects or private
folders, start Ollama, download models or evaluate build files. A .NET runtime without
an SDK cannot build an SDK-style project. Match the project's target framework and
global.json with the required SDK; legacy Visual Studio projects may also need a
workload and targeting pack. Installed tools are not marked task-compatible or tested
until the actual project has been qualified through the normal Work path.

The production Workbench and ordinary Job/dispatcher/agent path are exercised with
a deterministic test provider for restart, result recovery, cancellation and retry.
Real BYOK/local inference, live account flows and complete customer distribution
qualification remain separate gates; this document makes no release-readiness claim.
