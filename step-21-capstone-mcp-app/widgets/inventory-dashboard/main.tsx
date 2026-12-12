import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/inventory.css";
import { InventoryDashboard } from "./InventoryDashboard";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <InventoryDashboard />
  </StrictMode>,
);
