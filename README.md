# Splitzo
Split a bill by item, to the cent.

- `index.html` is the whole app.
- `rates.json` is refreshed every day from the Reserve Bank of Australia by the workflow in `.github/workflows/rates.yml` (it runs `scripts/update_rates.py`).
- `manifest.webmanifest`, `sw.js` and the `icons` folder let a phone add Splitzo to its home screen and open it without a connection.
- `ocr/` is the receipt scanner. It runs on the phone itself: the photo is not uploaded anywhere.
  - `ocr/splitzo-scan.js` finds the receipt in the photo, straightens and cleans it, has it read, and sorts the text into items, charges and a total.
  - `ocr/tess7/` is the open-source Tesseract engine that does the reading (tesseract.js 7, Apache License 2.0; see `ocr/tess7/LICENSES.txt`). A phone downloads about 4.5 MB of it the first time somebody scans, and keeps it.
  - It is free and private, and it makes mistakes: the app asks people to check every line, and refuses a photo it cannot read rather than guess.
- `admin.html` is the owner's page: a switch that flips everyone between the AI reader and the free on-phone reader, and counters for what the AI has spent. It is locked with the reader's `ADMIN_CODE` secret, and the switch position lives in the reader's `STATE` KV namespace.
- `reader/splitzo-reader.js` is an optional, more accurate reader: a small Cloudflare Worker that passes the receipt photo to Claude and keeps the API key off the page. It costs money per scan. There are two ways to use it:
  - For one phone only: give the Worker a secret `ACCESS_CODE`, and put the Worker's address in `PRIVATE_READER_URL` in `index.html`. A phone that is given the code under "Have a reader code?" at the bottom of the page then uses the AI reader; everyone else keeps the on-phone scanner.
  - For everyone: put the Worker's address in `READER_URL` in `index.html`.
