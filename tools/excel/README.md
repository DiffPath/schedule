# Case Assignment workbook (Excel on the web)

Case lists hold case numbers, which hospital IT counts as PHI, so the day's list is split here, in a
workbook on the hospital's Office 365, and never goes to the scheduling app. The app only publishes
who's working, their services and the case types, and receives each pathologist's totals.

| File | What it is |
|---|---|
| `Case Assignment.xlsx` | The empty workbook: sheets Cases, Assignments, Settings. No data, no key. (Split cases adds Case types.) |
| `split-cases.ts` | Office Script behind the **Split cases** button. Same rules as the app had (ported from `case-distribution.js`). |
| `split-delnor.ts` | Office Script behind the **Split Delnor** button: a list cut into batches, in order, for the day's Delnor sign-ups, even by RVU. |
| `show-settings.ts` | Office Script **Show settings**: brings back the Settings sheet, which Split cases keeps very hidden. |
| `../../functions/case-api.js` | The `caseApi` Cloud Function the script calls. |
| `../../addin/` | The **Load case log** Excel add-in: opens Epic's password-protected export in the browser and puts it on Cases (or Delnor cases). See below. |

## One-time setup

1. **Key and endpoint** (from the repo folder, Firebase CLI signed in):
   ```
   firebase functions:secrets:set CASE_API_KEY
   firebase deploy --only functions:caseApi
   ```
   Type any long random text as the key when asked, and keep it for step 4.
2. **Upload** `Case Assignment.xlsx` to your OneDrive or a SharePoint folder and open it in the browser.
3. **Scripts:** Automate → New Script → replace the code with `split-cases.ts` → rename it *Split cases* →
   Save → in the script's **…** menu choose *Add in workbook* (puts a button on the sheet). Do the same
   with `split-delnor.ts` as *Split Delnor*, and `show-settings.ts` as *Show settings* (no button needed).
   Copy the code from a plain-text editor (Notepad, VS Code); the files are plain ASCII.
4. **Settings sheet:** B1 is the endpoint address (check it matches the URL the deploy printed for
   `caseApi`); type the key into B2.
5. **Read-only people** (pathologists who only look at Assignments): share the workbook with them as
   *Can view*. Split cases makes Settings very hidden after every split, so it isn't in their tabs or in
   Excel's Unhide list, and they can't run scripts to bring it back. Editors run **Show settings**
   (Automate → All scripts) to see it; the next split hides it again. This isn't protection: a downloaded
   copy still holds the sheet and its key. To stop that, have IT turn off downloads for view-only people
   (SharePoint sharing settings), so they can only view it in the browser.

## Every day

- Export Epic's case log and get it onto `Cases!A1`: Home → **Load case log** → choose the file; or,
  where add-ins are blocked, the same page in a browser tab (below) copies it for you to paste; or open
  it and paste it by hand. Click **Split cases**, then assign in Epic from **Assignments** ("Typed in Epic" is
  the name to enter).
- **Assignments** is laid out for the pathologists who read it: a dark band with the day, the number of
  cases (in yellow, how many have no pathologist) and when the split was run and recorded; who got what,
  with a bar for each person's minutes; then every case in Epic's order, each row tinted in its
  pathologist's schedule colour, with filter buttons on the headings (a filter in view-only mode is just
  for that person).
  Ctrl+F finds a case. The colours are copied into the script (`PATH_COLORS`, by pathologist id, from
  schedule.css `--p1`..`--p6`); a new pathologist gets grey until one is added there. Delnor (olive green)
  and CDH (brown) differ from the app's colours so their rows don't look like Dr. Mujeeb's or Dr. Raouf's.
- Cases Epic already shows assigned (the log's **Assigned Users** column, typically frozens and EBUS) keep
  that pathologist: the Staff Pathologist line if there is one, otherwise the pathologist on the case (the
  Intraoperative Consultant). Their minutes count toward that person's even day, so everyone else's share
  evens out around them. The Note says "Already assigned in Epic". If that pathologist isn't working that
  day, the case stays theirs but is left out of the split and out of the record.
- Neighbouring cases are kept together: once the rules above (Epic's assignments, services, who may read
  what, Delnor's quarter) have had their say, the cases left open are arranged in runs down the list, one
  person per run, so assigning in Epic goes person by person. It may leave someone up to 5% of their day
  (at least 10 minutes) further from even than a plain split would; Delnor's pathologists stay within Split
  Delnor's 10% (at least 0.75 RVU) of even work RVUs. On the sample logs this cut the changes of person down
  the list from 50-70 to 10-15 (15-25 on Delnor days). Minutes stay even; case counts can differ more.
  To change the allowance, edit `RUN_TOL` / `RUN_TOL_MIN` (and `RUN_TOL_RVU*` for Delnor) at the top of the script.
- Delnor's quarter is made of neighbours too: whole stretches of adjacent Delnor-ticked cases, the biggest
  stretch first, then the piece of a remaining stretch that best fills the gap. It lands within 5% of the
  quarter (at least 10 minutes), so 25-26% rather than exactly 25%; when fewer ticked cases come in than a
  quarter, Delnor gets all of them.
- CDH days (CDH picked in one of the day's slots on the app's Delnor sheet): Delnor and CDH together take
  one full-time pathologist's share, a third of the day with two of ours and a quarter with three. They
  split it half and half, or CDH takes all of it when no one from Delnor signed up. Delnor's half is
  picked first, from Delnor-ticked types, the same way as above. CDH's half is picked next from what's left,
  from types ticked for CDH or Delnor (Assign → Case types → CDH). All of CDH's cases go to its one
  pathologist (Ajay Patel; name and "Typed in Epic" are under Delnor pathologists on the Delnor page).
  Needs the caseApi function deployed after Dec 2026: older ones drop the CDH flags.
- A plain "Lymph node" that is the only specimen on its case (an excision biopsy, usually worked up) is
  priced as the app's **Lymph node, on its own** case type, not **Lymph node, with other specimens** (nodes sent with a
  resection). Edit its minutes on Cases -> Case types in the app; without that type, lone nodes price as before.
- **Changing who gets a case** (editors only): pick another name in the case's Pathologist cell (a
  dropdown of the day's team). The row's colour, "Typed in Epic", and the summary's cases, minutes and bars
  follow at once. The app's running totals are corrected by the next **Split cases** of a new list: before
  splitting, it reads the last split as it was left and replaces that day's record with the corrected
  totals (fair shares stay as split). A split that left cases unassigned is recorded then too, once
  every case has a pathologist. The hidden columns J:N hold what this needs (record key, each case's
  original pathologist and exact minutes): leave them be. The Note column keeps what the split wrote.
- **Case types** (a sheet Split cases makes beside Assignments and rewrites on every split): what the
  split weighed and routed each case by, as the app published it. It lists every case type with the words
  that recognize it, billing codes and work RVUs, first and additional minutes, usual slides, the service
  it goes to (and the backup after "then"), who may read it, and whether it may go to Delnor or CDH.
  Rows are grouped as on the app's page and have filter buttons. Below them are the settings (default
  minutes, the slide effect, the FNA cell block) and what each column means. It is a copy for reference:
  case types are still changed in the app (Assign -> Case types), and edits on the sheet are not used. If
  writing it fails, the split and its record still stand (the script's log says why).
- Pasting the same list again gives the same split (hand changes dropped) and replaces its record rather
  than counting it twice.
- If a script does nothing at all, connect to the hospital VPN and try again (the network can block Excel's script runner).
- The app must have been opened by the director within the last ~10 working days (it publishes the team
  then); the script says so if not.

## Load case log (add-in)

A button on Excel's Home tab that saves opening the export, typing its password and pasting. It opens a
panel: choose the downloaded .xlsx (or drop it on the panel), and the log lands on `Cases!A1` (or
`Delnor cases!A2`), as text, exactly as Epic's file shows it. Then click Split cases as usual.

- The file is unlocked and read **in the browser, on that computer** (`addin/caselog.js`, no libraries,
  no network calls); it is never uploaded. Only the add-in's own code comes from the web, from this
  repo's GitHub Pages site (`https://diffpath.github.io/schedule/addin/`).
- The export password is typed in the panel; *Remember on this computer* keeps it in that browser.
- **Where add-ins are blocked**, open the same page in an ordinary browser tab:
  `https://diffpath.github.io/schedule/addin/taskpane.html` (bookmark it). Choose the log there and it is
  copied, in Excel's own clipboard format (multi-line cells stay one cell, everything stays text); click
  `Cases!A1` (or `Delnor cases!A2`), Ctrl+V, Split cases. It also shows the rows it read. If the browser
  won't copy straight away, it says so and a **Copy** button does it.
- Handles both kinds of password protection Excel writes (Agile and Standard) and unprotected files;
  not old .xls files.

**Setup, once per person** (in Excel on the web, the Case Assignment workbook open):

1. Save `addin/manifest.xml` somewhere on the computer (from GitHub: open the file → *Download raw file*).
2. Home → **Add-ins** → **More Add-ins** (or *Advanced*) → **My Add-ins** tab → **Upload My Add-in** →
   Browse → `manifest.xml` → Upload.
3. **Load case log** appears at the right end of the Home tab (or under Home → Add-ins).

If **Upload My Add-in** is missing or refused, IT has turned off adding add-ins: they can deploy the same
`manifest.xml` for chosen people (Microsoft 365 admin center → Settings → Integrated apps → Upload custom
apps). A browser-uploaded add-in can disappear after clearing the browser's cache; upload it again.

## Split Delnor

A separate list divided only among the Delnor pathologists signed up on the app's Delnor sheet for the
day (the same day Split cases uses: today before 3 pm, else the next working day).

- Paste the list at `Delnor cases!A2` (the first run makes the *Delnor cases* and *Delnor assignments*
  sheets), click **Split Delnor**, then assign in Epic from **Delnor assignments**.
- The list keeps its order and is cut into one batch per pathologist (say cases 1–20, 21–40, 41–60). The cuts
  are placed so the batches' RVUs come out as even as they can without reordering.
- If that still leaves a batch more than 10% of an even share off (at least 0.75 RVU; say a big prostate
  biopsy on a short list), the fewest cases possible change batch to bring the RVUs closer to even. Those
  rows say "Out of list order" in the Note column, and the summary lists each batch's runs (`1 to 10, 12 to 15`).
  The rows stay in list order. A case bigger than an even share stays where it is.
- The first batch goes to whoever has gone longest without one (never had one comes first; ties go
  alphabetically), the second batch to the next longest, and so on, whoever signs up. Settings B7
  remembers who had the first batch when; clear it to start over.
- Only work RVUs count: each case's billed codes × units at the CMS work RVU, stains left out. No minutes,
  case types, services or ahead/behind. Cases stay whole.
- Nothing is sent back to the app. Splitting the same day again (the same list, or after the sign-ups
  changed) doesn't count that day twice.
- Delnor cases!A1 holds a label; paste the list at A2, under it (pasting at A1 works too).
- For the local assignment automation (assign-delnor.ahk): it pastes only when it finds that label, as
  `#RUN <stamp>`, the list, then `#END` (rows below `#END` are ignored); the stamp comes back at
  Delnor assignments!A2.

Cases!A1 holds a label ("Paste the case log here, at A1."); paste over it. The local case assignment
automation (assign-cases.ahk, Ctrl+Shift+1) works the same way as the Delnor one: it pastes below the
label only when it finds it, as `#RUN <stamp>`, the list, then `#END`; the stamp comes back at
Assignments!A2 (in the band, unseen) and it copies Assignments from there, taking the rows that start with a case number.
Its Ctrl+Shift+5 (assign from the sheet as it stands) checks Assignments!A1 starts "N cases split for YYYY-MM-DD":
Split cases writes that summary there last, also unseen in the band.
