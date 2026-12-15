# Pond Diary

Pond Diary is a Home Assistant add-on for logging water readings, treatments, events, and pond photos. It serves a responsive web interface through Home Assistant Ingress.

## Install in Home Assistant

For a local install, copy the entire [pond_diary](pond_diary) folder into your Home Assistant local add-ons directory. Reload the app store, install **Pond Diary** from the local apps section, and start it. Select **Open Web UI** to use it on desktop or mobile.

For installation from Git, add the repository URL in the Home Assistant app store after the project files have been pushed to the repository.

See the Home Assistant guides for [local apps](https://contributors.home-assistant.io/apps/first-app/) and [Git repositories](https://contributors.home-assistant.io/apps/guides/repository/).

## Pond profile

Version 1.0.8 adds **Pond profile** to the navigation on desktop and mobile. Save your pond volume in litres (including whether it is estimated), fish species with optional counts and sizes, filtration details and pump flow, UV installation and power, aeration details, and additional context such as plants, shade, or feeding habits. All fields are optional; leave unknown values blank. Use **Add species** to add fish rows and **Save profile** to persist your changes. The profile is shared across devices and survives add-on restarts and updates in the existing `/data/pond.sqlite` database. Saving a stale profile reports a conflict rather than overwriting a newer edit from another device.

Under **Home Assistant readings**, select a suggested entity ID or enter one directly for water temperature, filtration status, aerator status, and UV status. Equipment entities must report `on` or `off`, for example `switch.pond_filter`, `switch.pond_aerator`, and `switch.pond_uv`. Temperature entities must report a numeric temperature with `°C`, `°F`, or `K` as the unit. You can save mappings even when an entity is temporarily unavailable. The page shows the current values and timestamps, refreshes every 30 seconds while visible, and has a **Refresh readings** button. Unavailable, unknown, missing, and unconfigured readings stay distinct from an off state.

The add-on uses the [Home Assistant Core API proxy](https://contributors.home-assistant.io/apps/supervisor-api/core/) with `homeassistant_api: true`. Its Supervisor credential stays on the server. The profile page reads entity states. No extra access token or OpenAI key is needed for this page. Entity readings are unavailable when running locally outside Home Assistant; profile editing still works.

The profile and current readings are available through the Ingress-protected `GET /api/pond-profile/context` endpoint as structured data, including the saved profile revision, save time, observation time, raw entity states, and temperature converted to Celsius.

## Automatic Polish water analysis

Version 1.0.9 adds automatic analysis using OpenAI. It requires Home Assistant 2026.12 or later for authenticated links that open a specific report inside the app panel.

### One-time setup

1. Copy [pond_diary_analysis.yaml](home_assistant/pond_diary_analysis.yaml) into the Home Assistant `packages` directory, alongside the reminder package if you use it. It reads your existing `openai_project_key` secret. That secret should contain the raw OpenAI API key, without a `Bearer ` prefix. Keep the key in HA's `secrets.yaml`.
2. If packages are new to your HA configuration, add `packages: !include_dir_named packages` under the existing `homeassistant:` section. Check the HA configuration and restart **Home Assistant Core** once to load the new REST commands and script.
3. Update Pond Diary to 1.0.10 or later. Its analysis settings include:

   ```yaml
   analysis_enabled: true
   analysis_model: gpt-5.4-mini
   analysis_notify_service: notify.all_devices
   analysis_panel_path: /app/8ba7367a_pond_diary
   ```

   The notification action uses your existing **ALL_DEVICES** group. Change it if another installation uses a different group or phone action. The app path above is for this repository; a local installation uses `/app/local_pond_diary`. Restart the add-on after changing its configuration.

4. Configure and save **Pond profile**, including the temperature and equipment entity mappings. Save new water readings as usual. The **Water analysis** status panel shows the deadline, generation progress, setup issues, and retry buttons if needed.

### Configurable analysis prompt

From version 1.0.10, **Settings → Apps → Pond Diary → Configuration** also includes `analysis_prompt`, prefilled with the complete Polish prompt. For multiline editing, open the configuration menu and choose **Edit in YAML**. Keep the other settings and edit the text under `analysis_prompt: |-`, indented beneath that key. Save and restart **Pond Diary** to apply it; no HA Core restart is needed. The add-on reads options at startup, as described in the [Home Assistant options guide](https://contributors.home-assistant.io/apps/guides/options/).

The configured prompt replaces the built-in instructions in full and is sent verbatim as one OpenAI `instructions` string, without hidden additions. Pond context and test data are supplied separately as text-only JSON; photos are never included. Keep instructions to write in Polish and return the report fields defined by the app's fixed JSON schema: `language` (`pl`), `summary`, `parameters` (objects with `parameter` and `assessment`), `treatments`, `equipment`, `recommendations`, and `missing_information`. Customising the prompt changes the instructions; it does not change that schema or the app's Polish-output validation. The maximum prompt length is 20,000 characters. Setting `analysis_prompt: ""` (or whitespace only) restores the built-in default; older installations without this option also use the default.

Changes apply to new OpenAI submissions after the add-on restarts, including a pending batch that has not been submitted yet. A response already submitted to OpenAI keeps its original prompt when polling resumes. Existing reports, test results, dates, attachments, and the two-hour scheduling rules are not modified by a prompt change.

The key is resolved inside Home Assistant and is never sent back to Pond Diary, stored in its database, or exposed to the browser. The bridge returns only the OpenAI HTTP status and response body. Its script traces are disabled. The bridge makes HTTPS requests to the fixed OpenAI Responses API endpoint; no equipment actions are performed by the analysis. OpenAI API usage is billed to the project associated with your key. The default [GPT-5.4 mini model](https://developers.openai.com/api/docs/models/gpt-5.4-mini) supports Responses and structured output; the model can be changed in the add-on configuration.

### Timing and contents

Every newly saved water result joins the pending batch and sets its deadline to **save time + two hours**. Edits and deletions within the pending batch restart the wait; removing its last result cancels the batch. The measurement date can be in the past and does not move the timer into the past. A batch stays open until its report is saved, so a late result also invalidates an in-progress response and restarts the two-hour wait. After a successful report, the next new result starts a fresh batch. Editing an already analysed result preserves its original report and source snapshot. Entries that existed before this feature was installed are not automatically submitted to OpenAI.

At the deadline, Pond Diary freezes a snapshot containing every result in the pending batch, including repeated parameters, original measurement dates, entry/save times, units and notes; the saved pond profile; current HA temperature and filtration/aerator/UV readings with their timestamps and availability; and treatment entries from the preceding calendar month up to the snapshot time. Month ends are clamped, for example March 31 back to February 28 or 29. Treatment names and doses come from the entries; any product description is labelled as the library description at snapshot time. Entry photos are not sent to OpenAI. Missing readings remain unknown. The prompt requires Polish, distinguishes historical tests from current HA conditions, and treats user notes as data.

The report is saved as a normal **Event** titled **Analiza wody — …**, tagged **#analiza**. From version 1.0.10, reports focus on findings, significant risks, recommendations, and information genuinely needed for assessment. The pond profile and readings still inform the analysis, while the report omits a recap of the pond characteristics, raw input tables, routine equipment status lists, and the **Dane wykorzystane do analizy** section. Parameters are discussed only when they warrant a meaningful comment, and empty sections are omitted. Frozen source snapshots remain stored internally; later profile or treatment edits do not change them. Events support descriptions up to 40,000 characters for reports.

Only after the event is saved does Pond Diary call the configured HA notification action. The message includes both Android `clickAction` and iOS `url`, using a stable authenticated app route such as `/app/8ba7367a_pond_diary/entry/<entry-id>`. Tapping opens that report, including on mobile; HA remote access must already work for use away from home. A deleted report shows an unavailable-entry message. See the [Companion notification link documentation](https://companion.home-assistant.io/docs/notifications/notifications-basic/#opening-a-url).

### Recovery

The deadline, batch membership, frozen snapshot, OpenAI response ID, and notification outbox persist in SQLite. The worker checks every 30 seconds. On restart it resumes a saved [background response](https://developers.openai.com/api/docs/guides/background) rather than submitting it again. A new water result invalidates the previous batch revision, so a late response cannot create an obsolete report. Event creation and notification queuing happen in one database transaction.

Known rate-limit/server rejections retry up to three submissions. Polling and notification failures retry up to six times and then show a retry button. Notifications reuse the same tag to replace duplicates if a delivery acknowledgement is lost. If submission is interrupted before its response ID is saved, automatic resubmission stops because acceptance is uncertain; **Retry analysis** explicitly submits again and may incur another API charge. Poll retries resume the same response. Model refusals, malformed output, incomplete generation, and authentication errors never create successful analysis events. Setup failures leave the batch waiting until the HA bridge becomes available. Disable `analysis_enabled` to pause analysis and notification processing.

## Water test reminders

1. Update the add-on to version 1.0.2 or later. In its **Configuration** tab, set `reminder_token` to a random string of at least 32 characters, then restart the add-on.
2. Copy [pond_diary_reminder.yaml](home_assistant/pond_diary_reminder.yaml) to the `packages` folder in your Home Assistant configuration directory. Replace the two example `notify.mobile_app_…` actions with the actual phone actions listed in **Developer Tools → Actions**. Add or remove lines for your phones.
3. In Home Assistant's `secrets.yaml`, add these values. Use the same token as in the add-on. The URL below is for a local install. For a repository install, replace `local-pond-diary` with the add-on hostname from its info page or `ha apps info <app-id>`.

   ```yaml
   pond_diary_reminder_url: "http://local-pond-diary:8099/api/reminders/last-water-test"
   pond_diary_reminder_token: "YOUR_RANDOM_TOKEN_HERE"
   ```

4. If packages are new to your setup, add `packages: !include_dir_named packages` under the existing `homeassistant:` section of `configuration.yaml`. Check the configuration and restart Home Assistant.

Home Assistant checks the latest recorded water test at 9:00 a.m. in its configured time zone. It sends a reminder to each phone if 14 full days have elapsed and checks again the next morning. Saving a new test resets the countdown. With no recorded test, no reminder is sent. The read-only endpoint returns just the test timestamp and uses the internal add-on network.

## Run locally

From the repository root with Node.js 24 installed:

```powershell
npm ci --prefix pond_diary
node pond_diary/server.mjs
```

Open [Pond Diary on port 8099](http://127.0.0.1:8099/). The development server listens on loopback and stores its data in `.pond-data/`. Set `PORT` or `DATA_DIR` to use a different port or database directory.

In Home Assistant, the database and photos persist in the add-on's private `/data` directory. Home Assistant handles sign-in through Ingress.
