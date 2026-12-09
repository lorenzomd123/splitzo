# Splitzo
Split a bill by item, to the cent.

- `index.html` is the whole app.
- `rates.json` is refreshed every day from the Reserve Bank of Australia by the workflow in `.github/workflows/rates.yml` (it runs `scripts/update_rates.py`).
- `manifest.webmanifest`, `sw.js` and the `icons` folder let a phone add Splitzo to its home screen and open it without a connection.
