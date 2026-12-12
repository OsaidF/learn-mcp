import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import "../shared/inventory.css";
import { ReorderForm } from "./ReorderForm";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
