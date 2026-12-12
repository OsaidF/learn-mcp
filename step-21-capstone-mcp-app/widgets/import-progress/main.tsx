import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/inventory.css";
import { ImportProgress } from "./ImportProgress";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ImportProgress />
  </StrictMode>,
);
