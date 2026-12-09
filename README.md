# Splitzo
Split a bill by item, to the cent.

- `index.html` is the whole app.
- `rates.json` is refreshed every day from the Reserve Bank of Australia by the workflow in `.github/workflows/rates.yml` (it runs `scripts/update_rates.py`).
- `manifest.webmanifest`, `sw.js` and the `icons` folder let a phone add Splitzo to its home screen and open it without a connection.
- `reader/splitzo-reader.js` is the receipt reader: a small Cloudflare Worker that passes a receipt photo to Claude and keeps the API key off the page. The scan button stays hidden until the reader's address is put in `READER_URL` in `index.html`.
