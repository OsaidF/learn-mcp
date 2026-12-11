import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { DataTableWidget } from "./DataTableWidget";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DataTableWidget />
  </StrictMode>,
);
