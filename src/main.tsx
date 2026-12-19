import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { UIProvider } from "./components/ui";
import { firstLanguage } from "./i18n";

firstLanguage.then(() =>
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <UIProvider>
        <App />
      </UIProvider>
    </React.StrictMode>,
  ),
);
