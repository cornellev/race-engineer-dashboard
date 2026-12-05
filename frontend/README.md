# Frontend Design and Build

## Live telemetry

The browser still connects to `ws://127.0.0.1:8000/ws/stream`. The backend
subscribes to Zenoh; the browser does not connect to the router directly.
Configure the router using the backend's `ZENOH_CONNECT` setting.

- `global_ts` is the car's monotonic clock in **microseconds**. Sensor `ts`
  counters are also microseconds, may wrap through zero, and are not synchronized
  across boards. Charts, timers, slopes, and energy calculations use the original
  microsecond values. A car clock reset clears live chart history and ends an
  active run.
- `_t_publish_ns` is a Unix-epoch nanosecond timestamp used only for latency.
  Negative latency indicates clock disagreement; it is not converted to an
  absolute value. The backend's receive timestamp is not substituted for a
  missing sensor timestamp.
- The backend converts unavailable/non-finite readings to JSON `null`. The
  frontend represents missing numbers as `NaN` internally, displays `--`, leaves
  gaps in charts, and hides the gauge pointer or GPS marker when unavailable.
  Valid zero readings remain zero. GPS speed and wheel-filtered speed remain
  distinct. Brake pressure is displayed in **bar**, matching the current writer's
  calibration convention; historical imports must use the same units.
- The status banner distinguishes connection, waiting, receiving, and a stream
  that has gone silent for five seconds. Last readings remain visible during an
  outage. This is stream status: the car caches missing nodes, so receiving a
  snapshot does not establish freshness of every sensor within it.
- **Live: Start / Stop start and stop the car's bag service through the backend**
  (EVIL's live run opens and closes with it). The run's totals, laps and
  recording state come from the backend's `GET /run`, so every tab, a refresh
  and a second laptop show the same run. **Replay: Start / Stop track run
  statistics in the browser.** Either way, missing measurements and gaps longer
  than five seconds are excluded from energy/distance integration. Existing CSV
  and ROS `.db3` replay remains available.

Run `bun test` for telemetry/connection regression tests and `bun run build`
for TypeScript and production build checks.

## Getting Started

This project uses **Bun** as a package manager and runtime.
Run the following command in the frontend directory to start a dev environment.

```
bun run dev
```

This should start a dev environment at `port 5173` on your machine.

Make sure to specify a `VITE_GOOGLE_MAPS_API_KEY` and a
`VITE_GOOGLE_MAP_ID` in a newly created `.env` file. Follow the
format in the `.env.example` for the frontend. It's also listed here for reference.

```env
VITE_GOOGLE_MAPS_API_KEY=Your_Google_Maps_API_Key
VITE_GOOGLE_MAP_ID=Your_Google_Map_ID
```

To get your own **Google Maps API** keys and map ID,  
Head to the [Google Cloud Console](https://console.cloud.google.com/google/maps-hosted/overview),
create a new project, and go to `Keys and Credentials` to get your Google Maps `API_KEY`or
generate your own. Then, navigate to the `Map Management` tab, and create a new map to generate your own `MAP_ID`.  
Refer to the [Google Maps API](https://developers.google.com/maps/documentation/javascript/get-api-key) getting
started guide for more information.

As a note, the top level `docker compose up` works fine without
the frontend `.env` file, just follow the instructions in the top
level `README`. This frontend instruction is just for development
of the frontend UI in isolation from the backend.

## Design

### React + TypeScript + Vite

This template provides a minimal setup to get React working in Vite with HMR and some ESLint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Babel](https://babeljs.io/) (or [oxc](https://oxc.rs) when used in [rolldown-vite](https://vite.dev/guide/rolldown)) for Fast Refresh
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/) for Fast Refresh

**TailwindCSS + MUICharts + DaisyUI**  
This project utilizes these libraries for reusable components and style classes in React.
These are especially important for the Line Charts, buttons, menus and dashboard tile components.

### React Compiler

The React Compiler is not enabled on this template because of its impact on dev & build performances. To add it, see [this documentation](https://react.dev/learn/react-compiler/installation).

### Expanding the ESLint configuration

If you are developing a production application, we recommend updating the configuration to enable type-aware lint rules:

```js
export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      // Other configs...

      // Remove tseslint.configs.recommended and replace with this
      tseslint.configs.recommendedTypeChecked,
      // Alternatively, use this for stricter rules
      tseslint.configs.strictTypeChecked,
      // Optionally, add this for stylistic rules
      tseslint.configs.stylisticTypeChecked,

      // Other configs...
    ],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.node.json", "./tsconfig.app.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
]);
```

You can also install [eslint-plugin-react-x](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-x) and [eslint-plugin-react-dom](https://github.com/Rel1cx/eslint-react/tree/main/packages/plugins/eslint-plugin-react-dom) for React-specific lint rules:

```js
// eslint.config.js
import reactX from "eslint-plugin-react-x";
import reactDom from "eslint-plugin-react-dom";

export default defineConfig([
  globalIgnores(["dist"]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      // Other configs...
      // Enable lint rules for React
      reactX.configs["recommended-typescript"],
      // Enable lint rules for React DOM
      reactDom.configs.recommended,
    ],
    languageOptions: {
      parserOptions: {
        project: ["./tsconfig.node.json", "./tsconfig.app.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      // other options...
    },
  },
]);
```
