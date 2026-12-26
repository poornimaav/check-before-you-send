# Check before you send

See what someone could find in your file before you send it to them.

**[Open the page](https://poornimaav.github.io/check-before-you-send/)**. There is nothing to install, and your file is never uploaded.

Drop in a Word, Excel, PowerPoint, PDF or CSV file. The page lists what is hidden inside it, in plain words, and tells you how to remove it.

![The page listing hidden sheets, hidden columns and far-away data found in a price list](screenshot.jpg)

## Why

In one major UK Ministry of Defence data breach, the cause was [an emailed spreadsheet with hidden data in it](https://ico.org.uk/about-the-ico/media-centre/news-and-blogs/2025/07/explaining-our-approach-to-the-mod-data-breach/) that the sender hadn't noticed. Microsoft's Document Inspector helps, but it [can't detect data moved to far-away rows or columns](https://cy.ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/security/disclosing-documents-to-the-public-securely/avoid-an-accidental-breach-when-personal-information-is-hidden-in-spreadsheets), and it doesn't check PDFs.

## Use it

1. [Open the page](https://poornimaav.github.io/check-before-you-send/).
2. Drop a file on it.

To keep your own copy, download this repository (**Code > Download ZIP**), unzip it and open `index.html`. It works without internet.

To try it out, use the files in [`samples`](samples).

## Your file stays with you

The page reads the file inside your browser. A [rule at the top of `index.html`](index.html) makes the browser block every network request the page could make. It uses no outside code, so everything it does is in the four `.js` files here.

## What it looks for

| File | Checks |
|---|---|
| Word | Tracked changes and deleted text, comments, hidden text, white text |
| Excel | Hidden sheets, rows and columns, data far off to the side, invisible values, comments, data kept by pivot tables, links to other files |
| PowerPoint | Speaker notes, hidden slides, objects outside the slide, comments |
| Word, Excel and PowerPoint | Hidden objects, cropped pictures that may still hold the cut-off part, files stored behind charts, names and folder paths |
| PDF | Text under boxes, pen strokes, stamps or pictures, text that matches its background, cropped-out text, unapplied redactions, comments, attachments, hidden layers and form fields, leftovers of earlier versions, author |
| CSV | Columns that look like contact details, IDs, bank or card numbers, pay, passwords or keys |

## What it can't do

- It reports. It never changes your file.
- It can't see inside pictures, so it can't read a scanned page.
- It can't open password-protected files or the older `.doc`, `.xls` and `.ppt` formats. It tells you when that happens.
- In PDFs, it can miss text hidden by a patterned, gradient or partly see-through shape.
- It can miss things. A clean result is not a guarantee, so for anything sensitive, check the file yourself too.

## Tests

[Run the tests in your browser](https://poornimaav.github.io/check-before-you-send/tests/). They take a few seconds and have passed in Chrome and Edge on Windows. Most of the sample files were made with Microsoft Office, some with planted secrets and some clean, to check for both misses and false alarms.

If you change the code, test your own copy. Run this in the project folder (it needs Python), then open <http://localhost:8000/tests/>:

```bash
python -m http.server
```

---

Built with help from Claude Code.
