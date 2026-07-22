import type { LeadRecord } from "./chat-types.ts";
import { saveLead } from "./database.ts";
import { appendLeadToGoogleSheets, isGoogleSheetsConfigured } from "./google-sheets.ts";
import { initLeadDeliveryStatus, markLeadDeliveryChannel } from "./lead-delivery-status.ts";

export async function persistLead(lead: Partial<LeadRecord>): Promise<LeadRecord> {
  const storedLead = await saveLead(lead);
  const leadId = String(storedLead.id || "").trim();

  if (leadId) {
    storedLead.deliveryStatus = await initLeadDeliveryStatus(leadId);
  }

  if (!isGoogleSheetsConfigured()) {
    if (leadId) {
      storedLead.deliveryStatus = await markLeadDeliveryChannel(leadId, "sheet", "skipped", "Google Sheets is not configured");
    }
    return storedLead;
  }

  try {
    await appendLeadToGoogleSheets(storedLead);
    if (leadId) {
      storedLead.deliveryStatus = await markLeadDeliveryChannel(leadId, "sheet", "sent");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[google-sheets]", error);
    if (leadId) {
      storedLead.deliveryStatus = await markLeadDeliveryChannel(leadId, "sheet", "failed", message);
    }
  }

  return storedLead;
}
