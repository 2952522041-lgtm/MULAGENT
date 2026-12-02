import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import { initTheme } from "./store/useTheme";
import { App } from "./App";

initTheme();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
