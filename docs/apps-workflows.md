# Apps and reusable workflows

Apps are optional. Chat does not require a Composio key.

In Workbench, open **Connections → Discover** and search for GitHub or Gmail. Use **Connection setup** to configure your own Composio project. In the Composio dashboard, open **Settings → API Keys** and enter the project key into Aiden's protected field. Aiden validates it before replacing any existing configuration and clears the field after each attempt.

Choose **Connect** or **Add another account**, then **Review permissions** to open the official consent page. Composio processes the authorization and app data when you use the connection. Return to Aiden to see the verified result. In **Connected accounts**, review each account's health and any scopes the provider reports. Use **Disconnect** to remove Aiden's access and **Reconnect** when authorization expires. Review the provider's own connected-app settings to confirm any upstream grant has been removed.

## Create a workflow

1. Select one healthy connected account in **Connections → App workflows**.
2. Select an available action and enter its fields. Do not enter credentials in action inputs.
3. Choose a name and manual-only or daily/weekday scheduling.
4. Preview the exact account, action, pinned versions and input.
5. Save, then open **Automations** to run, pause, or inspect history.

Saving does not execute an action. Each external mutation requires its normal exact-action approval at execution time. A changed account, schema or input invalidates the prior preview. Schedules do not bypass approval and require the local Aiden execution host to be running.

The initial workflow surface supports one exact app action per run. It uses existing Automation revisions, Jobs, Attempts, Effects, Evidence and Verification. Missed and overlapping scheduled runs are skipped, and automatic retries are disabled for these workflows. Repeated delivery of the same creation or manual-run request does not create a second definition or trigger.

## Outcomes and recovery

Open the run from Automation history to inspect its canonical execution and Evidence. A successful read is an external observation, not independent verification of every statement it contains. Mutations require fresh provider readback before they can report verified success.

If a provider response is lost, the effect can remain unknown. Do not repeat an irreversible action to guess whether it worked. Keep the original run and use its reconciliation path; replay is not a substitute for resolving an unknown external outcome. Disconnecting or removing an Automation does not erase its historical execution truth.
