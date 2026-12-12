import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/inventory.css";
import { StockTable } from "./StockTable";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StockTable />
  </StrictMode>,
);
