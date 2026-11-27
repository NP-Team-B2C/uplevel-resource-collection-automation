# Uplevel Resource Collection Automation

A Node.js browser-automation script that bulk-creates **resource collections** on the **Uplevel** (Interview Kickstart) platform and adds child resources (MCQs, videos, classes, instructions and so on) to each one. It works from a CSV with **one row per resource**, and it does what you would do by hand:

1. Opens **Resource Collections → Create New**, fills in the details and saves.
2. On the new collection's page, opens **Add resources**, picks each resource by type and exact name, and clicks **Save**.
3. Moves on to the next collection.

Every collection's link and outcome is saved to a status file, so a run that stops partway can be continued with the same command.

Companion to [uplevel-mcq-automation](https://github.com/srushith/uplevel-mcq-automation): create MCQs with that tool, then group them into collections with this one.

---

## Table of Contents

- [How It Works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Connecting to Chrome (Required)](#connecting-to-chrome-required)
- [Input File](#input-file)
- [Usage](#usage)
- [Output and Resuming](#output-and-resuming)
- [Configuration Reference](#configuration-reference)
- [Project Structure](#project-structure)
- [Troubleshooting](#troubleshooting)
- [Notes & Caveats](#notes--caveats)

---

## How It Works

`rc_automation.js` runs in three stages:

1. **Read and check the CSV.** It groups the rows by `collection_name`, then checks the columns, effort format, Yes/No values and resource types. Problems are listed together, and nothing is created.
2. **Check against Uplevel (read-only).** It attaches to your already signed-in Chrome over the Chrome DevTools Protocol (CDP) at `http://127.0.0.1:9222`. Then it checks that:
   - each topic and "optional/alternate" value exists on the Create Resource Collection form;
   - each resource name matches **exactly one** resource of that type, using the same search the Add resources popup uses;
   - no collection with the same name already exists.

   If anything fails, it lists every problem and stops before creating anything.
3. **Create and fill each collection.** For each collection it:
   - fills the create form (name, description, timed test, max attempts, effort, topic, optional/alternate) and saves;
   - waits for Uplevel to open the new collection's page;
   - opens **Add resources**, filters by each resource's type, and selects each resource;
   - saves, then confirms from Uplevel's response that every resource is in the collection.

Because it uses your own Chrome session, it relies on you already being signed in to Uplevel. It never handles passwords.

---

## Requirements

- **Node.js** (with npm). A current LTS release is recommended.
- **Google Chrome**, launched with remote debugging enabled (see below).
- An **authenticated Uplevel session** in that Chrome window.
- The resources you want to add (MCQs, videos, ...) must **already exist** on Uplevel.

### Dependencies

| Package | Purpose |
|---|---|
| `playwright` | Browser automation / CDP connection |
| `csv-parser` | Reading the input and status CSVs |

---

## Installation

```bash
git clone https://github.com/<your-username>/uplevel-resource-collection-automation.git
cd uplevel-resource-collection-automation
npm install
```

The script connects to your own Chrome, so you don't need Playwright's bundled browsers.

---

## Connecting to Chrome (Required)

The script doesn't open its own browser. Start Chrome with remote debugging **before** running it, then sign in to Uplevel in that window. Chrome only allows this with a separate profile folder (`--user-data-dir`). That profile keeps your Uplevel login, so you only sign in the first time.

**Windows (PowerShell)**
```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222 --user-data-dir="C:\temp\chrome-debug"
```

**macOS**
```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome --remote-debugging-port=9222 --user-data-dir="/tmp/chrome-debug"
```

**Linux**
```bash
google-chrome --remote-debugging-port=9222 --user-data-dir="/tmp/chrome-debug"
```

If Chrome asks you to sign in to Chrome itself, choose **"Don't sign in"**. Then sign in on the Uplevel website. Keep this window open while the script runs, and don't close the tab it is using.

---

## Input File

Edit `rc_input.csv` (or make your own CSV). Use **one row per resource**. Rows with the same `collection_name` belong to the same collection, and resources are added in row order.

Fill in the collection details on the **first row** of each collection. You can leave them empty on the other rows; if a field is filled in more than once, the first value is used.

```csv
collection_name,description,timed_test,max_attempts,effort,topic,optional_or_alternate,resource_type,resource_name
Week 1 Practice,Practice MCQs to help you reinforce what we covered in the class.,No,,00:30,Engineering Management Behavioral,No,MCQ,Sample MCQ 1
Week 1 Practice,,,,,,,MCQ,Sample MCQ 2
Week 1 Practice,,,,,,,Video,Sample recap video
Week 2 Practice,Practice MCQs to help you reinforce what we covered in the class.,No,,00:20,Engineering Management Behavioral,No,MCQ,Sample MCQ 3
```

The included `rc_input.csv` uses placeholder resource names. Replace them with real names before running.

| Column | Required | Description |
|---|---|---|
| `collection_name` | Yes | The collection's name, exactly as it should appear on Uplevel. |
| `description` | No | Plain text for the description box. |
| `timed_test` | No | `Yes` or `No`. Empty means `No`. |
| `max_attempts` | No | A whole number, or empty. |
| `effort` | Yes (first row) | Hours:minutes, e.g. `00:30`. For a timed test, this is the max time. |
| `topic` | No | Exactly as it appears in Uplevel's Topic list, e.g. `Engineering Management Behavioral`. |
| `optional_or_alternate` | No | `No`, `Yes, Optional` or `Yes, Alternative`. Empty means `No`. |
| `resource_type` | Yes | `Class`, `Test`, `Resource Collection`, `MCQ`, `Feedback`, `Instruction`, `Video`, `Coding Problem`, `Free Form Question`, `Lab` or `Mock Interview`. |
| `resource_name` | Yes | The resource's exact name on Uplevel. |

Put double quotes around any value that contains a comma. You can edit the file in Excel or Google Sheets; save it as CSV ("CSV UTF-8" in Excel is fine).

---

## Usage

**1. Check first.** This creates nothing. It confirms that every topic and resource exists, that names are unique, and that none of the collections exist yet.

```bash
node rc_automation.js --check
```

**2. Do one collection as a test**, then look at it on Uplevel:

```bash
node rc_automation.js --limit 1
```

**3. Run the rest:**

```bash
node rc_automation.js
```

| Option | Effect |
|---|---|
| `my_file.csv` | Use another CSV instead of `rc_input.csv`. |
| `--check` | Check everything against Uplevel and create nothing. |
| `--limit N` | Only do the next N collections that aren't finished. |

`npm run check` and `npm start` are shortcuts for the check and the full run.

---

## Output and Resuming

Progress is written to `<your csv name>_status.csv` next to your CSV, for example `rc_input_status.csv`:

```csv
time,collection_name,collection_url,resources_in_collection,status,note
"2026-11-27T18:19:06Z","Week 1 Practice","https://uplevel.interviewkickstart.com/update_resource_collection/1234/","0","Created","Collection created, adding resources next"
"2026-11-27T18:19:14Z","Week 1 Practice","https://uplevel.interviewkickstart.com/update_resource_collection/1234/","3","Completed","Added 3 resource(s)"
```

| Status | Meaning |
|---|---|
| `Created` | The collection was created; resources were being added. |
| `Completed` | The collection exists and has all its resources. |
| `Failed` | Something went wrong; the note says what. |

The script stops at the first failure. Fix the problem, then **run the same command again**:

- Completed collections are skipped.
- A collection that was created but not finished is **reused**, and only the missing resources are added. Resources already in a collection are never added twice, and nothing is ever removed.

To start completely over, delete the status file. Collections that already exist on Uplevel will then make the check stop, which prevents duplicates.

---

## Configuration Reference

These values are hard-coded in `rc_automation.js`:

| Setting | Value |
|---|---|
| Uplevel URL | `https://uplevel.interviewkickstart.com` (`BASE_URL`) |
| CDP endpoint | `http://127.0.0.1:9222` (`CDP_URL`) |
| Default input | `rc_input.csv` |

The script relies on the Uplevel pages' element IDs (`#id_resource_collection_name`, `#id_effort_value`, `#id_resource_collection_topic`, `#id_resource_collection_genre`, `#id_btn_resource_collection_save`, `#id_modal_resources`, `#id_ddl_resource_types`, `#id_ddl_resources_search`, `#id_btn_update_resources`). It also relies on page-level JavaScript the Uplevel pages expose (`quillInlineDescription`, `added_resources`, and the search endpoint `/get_resources_for_resource_type/`).

---

## Project Structure

```
uplevel-resource-collection-automation/
├── rc_automation.js     # The automation script (entry point)
├── rc_input.csv         # Example input: one row per resource (replace with your own)
├── package.json         # Project metadata and dependencies
├── package-lock.json    # Locked dependency tree
├── .gitignore           # Excludes node_modules/, *_status.csv, logs, etc.
└── README.md            # This file
```

---

## Troubleshooting

| Message | What to do |
|---|---|
| `Could not connect to Chrome` | Open the debug Chrome window from [Connecting to Chrome](#connecting-to-chrome-required). |
| `Not signed in to Uplevel` | Sign in to Uplevel in the debug Chrome window. |
| `... was not found on Uplevel` | The name doesn't exactly match a resource of that type. Check spelling, spaces and `resource_type`. |
| `... resources are named ... on Uplevel` | More than one resource has that exact name, so the script can't tell which you mean. Rename one on Uplevel. |
| `A collection with this name already exists` | It was probably made earlier. Remove it from the CSV, or use a different name. |
| `topic ... was not found` | Copy the topic exactly as it appears in the Topic list on Uplevel's Create Resource Collection page. |

---

## Notes & Caveats

- **Session-dependent:** the script uses your signed-in Chrome session.
- **Page-dependent:** it relies on Uplevel's element IDs and page scripts. If Uplevel changes those pages, the script may need updating. The `--check` step and the post-save verification are there to catch this early.
- **Adds, never removes:** re-running only adds missing resources. To remove a resource, do it on Uplevel.
- **Specific to Uplevel / Interview Kickstart:** URLs and the workflow are tailored to `uplevel.interviewkickstart.com`.
