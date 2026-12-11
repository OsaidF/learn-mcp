import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/styles.css";
import { DraftOrder } from "./DraftOrder";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <DraftOrder />
  </StrictMode>,
);
