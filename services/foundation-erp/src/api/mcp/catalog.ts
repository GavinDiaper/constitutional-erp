export interface McpFunctionDef {
  name: string;
  domain: "o2c" | "p2p" | "r2r" | "h2r" | "inv" | "bom" | "proj" | "tax" | "itr" | "sys";
  description: string;
  entity?: string; // e.g., "Customer", "PurchaseOrder", "Employee"
  action?: string; // e.g., "create", "activate", "approve"
  inputSchema?: {
    type: "object";
    required?: string[];
    properties?: Record<string, { type?: string; enum?: string[]; description?: string; "x-lookup"?: string }>;
  };
  outputSchema?: {
    type?: string;
    description?: string;
    oneOf?: Array<{ type: string; additionalProperties?: boolean; items?: Record<string, unknown> }>;
    additionalProperties?: boolean;
  };
  riskLevel?: "Low" | "Medium" | "High";
  governanceTag?: string; // e.g., "O2C.Customer.Create" or "P2P.PO.Approve"
}

export const mcpCatalog: McpFunctionDef[] = [
  // ── O2C ──────────────────────────────────────────────────────────────────
  { name: "o2c_create_customer", domain: "o2c", entity: "Customer", action: "create", description: "Create a customer in Draft state", riskLevel: "Low", governanceTag: "O2C.Customer.Create" },
  { name: "o2c_activate_customer", domain: "o2c", entity: "Customer", action: "activate", description: "Activate a Draft customer", riskLevel: "Low", governanceTag: "O2C.Customer.Activate" },
  {
    name: "o2c_create_quote",
    domain: "o2c",
    entity: "Quote",
    action: "create",
    description: "Create a sales quote in Draft state",
    riskLevel: "Low",
    governanceTag: "O2C.Quote.Create",
    inputSchema: {
      type: "object",
      required: ["customerId", "currencyCode", "legalEntityId"],
      properties: {
        customerId: { type: "string", description: "Customer identifier" },
        currencyCode: { type: "string", description: "3-letter currency code" },
        legalEntityId: { type: "string", description: "Owning legal entity" },
        projectId: { type: "string", description: "Optional project linkage", "x-lookup": "query/proj_project" }
      }
    }
  },
  { name: "o2c_create_contract", domain: "o2c", entity: "Contract", action: "create", description: "Create a service contract with its first Draft version", riskLevel: "Medium", governanceTag: "O2C.Contract.Create" },
  { name: "o2c_amend_contract", domain: "o2c", entity: "Contract", action: "amend", description: "Create a new Draft amendment version of a contract", riskLevel: "Medium", governanceTag: "O2C.Contract.Amend" },
  { name: "o2c_approve_contract", domain: "o2c", entity: "Contract", action: "approve", description: "Approve a Draft contract version (governed by value tier and risk)", riskLevel: "High", governanceTag: "O2C.Contract.Approve" },
  { name: "o2c_add_quote_line", domain: "o2c", entity: "Quote", action: "addLine", description: "Add a line item to a quote", riskLevel: "Low", governanceTag: "O2C.Quote.AddLine" },
  { name: "o2c_send_quote", domain: "o2c", entity: "Quote", action: "send", description: "Send a Draft quote to the customer", riskLevel: "Low", governanceTag: "O2C.Quote.Send" },
  { name: "o2c_accept_quote", domain: "o2c", entity: "Quote", action: "accept", description: "Accept a Sent quote", riskLevel: "Low", governanceTag: "O2C.Quote.Accept" },
  { name: "o2c_reject_quote", domain: "o2c", entity: "Quote", action: "reject", description: "Reject a Draft or Sent quote", riskLevel: "Low", governanceTag: "O2C.Quote.Reject" },
  { name: "o2c_expire_quote", domain: "o2c", entity: "Quote", action: "expire", description: "Mark a Sent quote as Expired", riskLevel: "Low", governanceTag: "O2C.Quote.Expire" },
  { name: "o2c_convert_quote_to_order", domain: "o2c", entity: "Quote", action: "convertToOrder", description: "Convert an Accepted quote to a sales order", riskLevel: "Medium", governanceTag: "O2C.Quote.Convert" },
  { name: "o2c_assign_order_project", domain: "o2c", entity: "Order", action: "assignProject", description: "Assign or update project on a sales order", riskLevel: "Low", governanceTag: "O2C.Order.AssignProject" },
  { name: "o2c_confirm_order", domain: "o2c", entity: "Order", action: "confirm", description: "Confirm a Draft sales order", riskLevel: "Medium", governanceTag: "O2C.Order.Confirm" },
  { name: "o2c_allocate_order", domain: "o2c", entity: "Order", action: "allocate", description: "Allocate stock for a Confirmed order", riskLevel: "Medium", governanceTag: "O2C.Order.Allocate" },
  { name: "o2c_ship_order", domain: "o2c", entity: "Order", action: "ship", description: "Mark an Allocated order as Shipped", riskLevel: "Low", governanceTag: "O2C.Order.Ship" },
  { name: "o2c_close_order", domain: "o2c", entity: "Order", action: "close", description: "Close a Shipped order", riskLevel: "Low", governanceTag: "O2C.Order.Close" },
  { name: "o2c_cancel_order", domain: "o2c", entity: "Order", action: "cancel", description: "Cancel a sales order", riskLevel: "High", governanceTag: "O2C.Order.Cancel" },
  { name: "o2c_generate_invoice", domain: "o2c", entity: "Order", action: "generateInvoice", description: "Generate an AR invoice from a Shipped order", riskLevel: "Medium", governanceTag: "O2C.Order.GenerateInvoice" },
  { name: "o2c_create_shipment", domain: "o2c", entity: "Shipment", action: "create", description: "Create shipment for a Confirmed or Allocated order", riskLevel: "Low", governanceTag: "O2C.Shipment.Create" },
  { name: "o2c_execute_shipment", domain: "o2c", entity: "Shipment", action: "execute", description: "Mark a Planned shipment as Shipped", riskLevel: "Low", governanceTag: "O2C.Shipment.Execute" },
  { name: "o2c_deliver_shipment", domain: "o2c", entity: "Shipment", action: "deliver", description: "Mark a Shipped shipment as Delivered", riskLevel: "Low", governanceTag: "O2C.Shipment.Deliver" },
  { name: "o2c_cancel_shipment", domain: "o2c", entity: "Shipment", action: "cancel", description: "Cancel a shipment", riskLevel: "Medium", governanceTag: "O2C.Shipment.Cancel" },
  { name: "o2c_post_ar_invoice", domain: "o2c", entity: "ARInvoice", action: "post", description: "Post a Draft AR invoice", riskLevel: "Medium", governanceTag: "O2C.ARInvoice.Post" },
  { name: "o2c_cancel_ar_invoice", domain: "o2c", entity: "ARInvoice", action: "cancel", description: "Cancel an AR invoice", riskLevel: "High", governanceTag: "O2C.ARInvoice.Cancel" },
  { name: "o2c_register_payment", domain: "o2c", entity: "ARPayment", action: "register", description: "Register an AR payment receipt", riskLevel: "Medium", governanceTag: "O2C.ARPayment.Register" },
  { name: "o2c_apply_ar_payment", domain: "o2c", entity: "ARPayment", action: "apply", description: "Apply a Received AR payment to an invoice", riskLevel: "Medium", governanceTag: "O2C.ARPayment.Apply" },
  { name: "o2c_reconcile_ar_payment", domain: "o2c", entity: "ARPayment", action: "reconcile", description: "Reconcile an Applied AR payment", riskLevel: "Medium", governanceTag: "O2C.ARPayment.Reconcile" },
  { name: "o2c_cancel_ar_payment", domain: "o2c", entity: "ARPayment", action: "cancel", description: "Cancel an AR payment", riskLevel: "High", governanceTag: "O2C.ARPayment.Cancel" },

  // ── P2P ──────────────────────────────────────────────────────────────────
  {
    name: "p2p_create_requisition",
    domain: "p2p",
    entity: "Requisition",
    action: "create",
    description: "Create a purchase requisition in Draft state",
    riskLevel: "Low",
    governanceTag: "P2P.Requisition.Create",
    inputSchema: {
      type: "object",
      required: ["requester", "department", "currencyCode", "neededByDate", "legalEntityId"],
      properties: {
        requester: { type: "string", description: "Requester identifier" },
        department: { type: "string", description: "Requesting department" },
        currencyCode: { type: "string", description: "3-letter currency code" },
        neededByDate: { type: "string", description: "Requested delivery date (YYYY-MM-DD)" },
        legalEntityId: { type: "string", description: "Owning legal entity" }
      }
    }
  },
  {
    name: "p2p_add_requisition_line",
    domain: "p2p",
    entity: "Requisition",
    action: "addLine",
    description: "Add a line to a Draft requisition",
    riskLevel: "Low",
    governanceTag: "P2P.Requisition.AddLine",
    inputSchema: {
      type: "object",
      required: ["requisitionId", "description", "quantity", "unitPrice"],
      properties: {
        requisitionId: { type: "string", description: "Draft requisition id", "x-lookup": "query/p2p_requisition" },
        description: { type: "string", description: "Line description" },
        quantity: { type: "number", description: "Quantity (> 0)" },
        unitPrice: { type: "number", description: "Unit price (>= 0)" },
        taxCodeId: { type: "string", description: "Optional tax code", "x-lookup": "query/tax_code" },
        countryCode: { type: "string", description: "Optional ISO-3166 alpha-2 country for tax determination" }
      }
    }
  },
  {
    name: "p2p_update_requisition_line",
    domain: "p2p",
    entity: "Requisition",
    action: "updateLine",
    description: "Update a line on a Draft requisition",
    riskLevel: "Low",
    governanceTag: "P2P.Requisition.UpdateLine",
    inputSchema: {
      type: "object",
      required: ["requisitionId", "requisitionLineId", "description", "quantity", "unitPrice", "expectedVersion"],
      properties: {
        requisitionId: { type: "string", description: "Draft requisition id" },
        requisitionLineId: { type: "string", description: "Draft requisition line id" },
        description: { type: "string", description: "Updated line description" },
        quantity: { type: "number", description: "Quantity (> 0)" },
        unitPrice: { type: "number", description: "Unit price (>= 0)" },
        expectedVersion: { type: "integer", description: "Exact requisition version" }
      }
    }
  },
  {
    name: "p2p_remove_requisition_line",
    domain: "p2p",
    entity: "Requisition",
    action: "removeLine",
    description: "Remove a line from a Draft requisition",
    riskLevel: "Low",
    governanceTag: "P2P.Requisition.RemoveLine",
    inputSchema: {
      type: "object",
      required: ["requisitionId", "requisitionLineId", "expectedVersion"],
      properties: {
        requisitionId: { type: "string", description: "Draft requisition id" },
        requisitionLineId: { type: "string", description: "Draft requisition line id" },
        expectedVersion: { type: "integer", description: "Exact requisition version" }
      }
    }
  },
  { name: "p2p_submit_requisition", domain: "p2p", entity: "Requisition", action: "submit", description: "Submit a Draft requisition for approval", riskLevel: "Low", governanceTag: "P2P.Requisition.Submit" },
  { name: "p2p_approve_requisition", domain: "p2p", entity: "Requisition", action: "approve", description: "Approve a Submitted requisition", riskLevel: "Medium", governanceTag: "P2P.Requisition.Approve" },
  { name: "p2p_reject_requisition", domain: "p2p", entity: "Requisition", action: "reject", description: "Reject a Submitted requisition", riskLevel: "Low", governanceTag: "P2P.Requisition.Reject" },
  { name: "p2p_cancel_requisition", domain: "p2p", entity: "Requisition", action: "cancel", description: "Cancel a Draft or Submitted requisition", riskLevel: "Low", governanceTag: "P2P.Requisition.Cancel" },
  { name: "p2p_convert_requisition_to_po", domain: "p2p", entity: "Requisition", action: "convertToPO", description: "Convert an Approved requisition to a PO", riskLevel: "Medium", governanceTag: "P2P.Requisition.Convert" },
  { name: "p2p_create_supplier", domain: "p2p", entity: "Supplier", action: "create", description: "Create a supplier in Draft state", riskLevel: "Low", governanceTag: "P2P.Supplier.Create" },
  { name: "p2p_activate_supplier", domain: "p2p", entity: "Supplier", action: "activate", description: "Activate a Draft supplier", riskLevel: "Medium", governanceTag: "P2P.Supplier.Activate" },
  { name: "p2p_suspend_supplier", domain: "p2p", entity: "Supplier", action: "suspend", description: "Suspend an Active supplier", riskLevel: "High", governanceTag: "P2P.Supplier.Suspend" },
  {
    name: "p2p_add_po_line",
    domain: "p2p",
    entity: "PurchaseOrder",
    action: "addLine",
    description: "Add a line to a Draft purchase order",
    riskLevel: "Low",
    governanceTag: "P2P.PurchaseOrder.AddLine",
    inputSchema: {
      type: "object",
      required: ["poId", "description", "quantity", "unitPrice"],
      properties: {
        poId: { type: "string", description: "Draft purchase order id", "x-lookup": "query/p2p_purchase_order" },
        description: { type: "string", description: "Line description" },
        quantity: { type: "number", description: "Quantity (> 0)" },
        unitPrice: { type: "number", description: "Unit price (>= 0)" }
      }
    }
  },
  { name: "p2p_create_po", domain: "p2p", entity: "PurchaseOrder", action: "create", description: "Create a purchase order in Draft state", riskLevel: "Low", governanceTag: "P2P.PO.Create" },
  { name: "p2p_approve_po", domain: "p2p", entity: "PurchaseOrder", action: "approve", description: "Approve a Draft purchase order", riskLevel: "High", governanceTag: "P2P.PO.Approve" },
  { name: "p2p_send_po", domain: "p2p", entity: "PurchaseOrder", action: "send", description: "Send an Approved purchase order to the supplier", riskLevel: "Medium", governanceTag: "P2P.PO.Send" },
  { name: "p2p_receive_goods_on_po", domain: "p2p", entity: "PurchaseOrder", action: "receiveGoods", description: "Record goods receipt against a Sent PO", riskLevel: "Medium", governanceTag: "P2P.PO.ReceiveGoods" },
  { name: "p2p_close_po", domain: "p2p", entity: "PurchaseOrder", action: "close", description: "Close a fully received purchase order", riskLevel: "Low", governanceTag: "P2P.PO.Close" },
  { name: "p2p_cancel_po", domain: "p2p", entity: "PurchaseOrder", action: "cancel", description: "Cancel a purchase order", riskLevel: "High", governanceTag: "P2P.PO.Cancel" },
  { name: "p2p_create_goods_receipt", domain: "p2p", entity: "GoodsReceipt", action: "create", description: "Create a goods receipt from a Sent/PartiallyReceived PO", riskLevel: "Low", governanceTag: "P2P.GoodsReceipt.Create" },
  { name: "p2p_goods_receipt_receive", domain: "p2p", entity: "GoodsReceipt", action: "receive", description: "Mark goods receipt as Received", riskLevel: "Low", governanceTag: "P2P.GoodsReceipt.Receive" },
  { name: "p2p_goods_receipt_accept", domain: "p2p", entity: "GoodsReceipt", action: "accept", description: "Accept a Received goods receipt", riskLevel: "Medium", governanceTag: "P2P.GoodsReceipt.Accept" },
  { name: "p2p_create_supplier_invoice", domain: "p2p", entity: "SupplierInvoice", action: "create", description: "Create a supplier invoice from an Accepted receipt", riskLevel: "Medium", governanceTag: "P2P.SupplierInvoice.Create" },
  { name: "p2p_validate_invoice", domain: "p2p", entity: "SupplierInvoice", action: "validate", description: "Validate a Draft supplier invoice", riskLevel: "Medium", governanceTag: "P2P.SupplierInvoice.Validate" },
  { name: "p2p_post_supplier_invoice", domain: "p2p", entity: "SupplierInvoice", action: "post", description: "Post a Validated supplier invoice", riskLevel: "High", governanceTag: "P2P.SupplierInvoice.Post" },
  { name: "p2p_cancel_invoice", domain: "p2p", entity: "SupplierInvoice", action: "cancel", description: "Cancel a supplier invoice", riskLevel: "High", governanceTag: "P2P.SupplierInvoice.Cancel" },
  { name: "p2p_create_ap_payment", domain: "p2p", entity: "APPayment", action: "create", description: "Create an AP payment in Draft state", riskLevel: "Low", governanceTag: "P2P.APPayment.Create" },
  { name: "p2p_receive_ap_payment", domain: "p2p", entity: "APPayment", action: "receive", description: "Mark an AP payment as Received", riskLevel: "Medium", governanceTag: "P2P.APPayment.Receive" },
  { name: "p2p_apply_ap_payment", domain: "p2p", entity: "APPayment", action: "apply", description: "Apply a Received AP payment to an invoice", riskLevel: "High", governanceTag: "P2P.APPayment.Apply" },
  { name: "p2p_reconcile_ap_payment", domain: "p2p", entity: "APPayment", action: "reconcile", description: "Reconcile an Applied AP payment", riskLevel: "Medium", governanceTag: "P2P.APPayment.Reconcile" },
  { name: "p2p_cancel_ap_payment", domain: "p2p", entity: "APPayment", action: "cancel", description: "Cancel an AP payment", riskLevel: "High", governanceTag: "P2P.APPayment.Cancel" },

  // ── R2R ──────────────────────────────────────────────────────────────────
  { name: "r2r_create_ledger", domain: "r2r", entity: "Ledger", action: "create", description: "Create a general ledger", riskLevel: "Low", governanceTag: "R2R.Ledger.Create" },
  { name: "r2r_create_account", domain: "r2r", entity: "Account", action: "create", description: "Create a chart of accounts entry", riskLevel: "Low", governanceTag: "R2R.Account.Create" },
  { name: "r2r_create_fiscal_year", domain: "r2r", entity: "FiscalYear", action: "create", description: "Create a fiscal year in Open state", riskLevel: "Low", governanceTag: "R2R.FiscalYear.Create" },
  { name: "r2r_start_year_close", domain: "r2r", entity: "FiscalYear", action: "startClose", description: "Place a fiscal year in Closing state", riskLevel: "High", governanceTag: "R2R.FiscalYear.StartClose" },
  { name: "r2r_close_fiscal_year", domain: "r2r", entity: "FiscalYear", action: "close", description: "Close a fiscal year", riskLevel: "High", governanceTag: "R2R.FiscalYear.Close" },
  { name: "r2r_create_fiscal_period", domain: "r2r", entity: "FiscalPeriod", action: "create", description: "Create a fiscal period in Open state", riskLevel: "Low", governanceTag: "R2R.FiscalPeriod.Create" },
  { name: "r2r_start_period_close", domain: "r2r", entity: "FiscalPeriod", action: "startClose", description: "Place a fiscal period in Closing state", riskLevel: "High", governanceTag: "R2R.FiscalPeriod.StartClose" },
  { name: "r2r_close_fiscal_period", domain: "r2r", entity: "FiscalPeriod", action: "close", description: "Close a fiscal period", riskLevel: "High", governanceTag: "R2R.FiscalPeriod.Close" },
  { name: "r2r_lock_fiscal_period", domain: "r2r", entity: "FiscalPeriod", action: "lock", description: "Lock a Closed fiscal period", riskLevel: "High", governanceTag: "R2R.FiscalPeriod.Lock" },
  { name: "r2r_create_manual_journal", domain: "r2r", entity: "Journal", action: "create", description: "Create a journal in Draft state", riskLevel: "Low", governanceTag: "R2R.Journal.Create" },
  { name: "r2r_add_journal_line", domain: "r2r", entity: "Journal", action: "addLine", description: "Add a debit/credit line to a journal", riskLevel: "Low", governanceTag: "R2R.Journal.AddLine" },
  { name: "r2r_post_journal", domain: "r2r", entity: "Journal", action: "post", description: "Post a Draft journal", riskLevel: "High", governanceTag: "R2R.Journal.Post" },
  { name: "r2r_reverse_journal", domain: "r2r", entity: "Journal", action: "reverse", description: "Reverse a Posted journal", riskLevel: "High", governanceTag: "R2R.Journal.Reverse" },
  { name: "r2r_cancel_journal", domain: "r2r", entity: "Journal", action: "cancel", description: "Cancel a Draft journal", riskLevel: "Low", governanceTag: "R2R.Journal.Cancel" },
  { name: "r2r_get_trial_balance", domain: "r2r", entity: "Journal", action: "getTrial Balance", description: "Get trial balance for a fiscal period", riskLevel: "Low", governanceTag: "R2R.Journal.GetTrialBalance" },

  // ── H2R ──────────────────────────────────────────────────────────────────
  { name: "h2r_create_employee", domain: "h2r", entity: "Employee", action: "create", description: "Create an employee (Candidate by default, or Active when requested)", riskLevel: "Low", governanceTag: "H2R.Employee.Create" },
  { name: "h2r_activate_employee", domain: "h2r", entity: "Employee", action: "activate", description: "Activate a Candidate employee", riskLevel: "Medium", governanceTag: "H2R.Employee.Activate" },
  { name: "h2r_place_on_leave", domain: "h2r", entity: "Employee", action: "placeOnLeave", description: "Place an Active employee on leave", riskLevel: "Low", governanceTag: "H2R.Employee.PlaceOnLeave" },
  { name: "h2r_return_from_leave", domain: "h2r", entity: "Employee", action: "returnFromLeave", description: "Return an OnLeave employee to Active", riskLevel: "Low", governanceTag: "H2R.Employee.ReturnFromLeave" },
  { name: "h2r_terminate_employee", domain: "h2r", entity: "Employee", action: "terminate", description: "Terminate an employee", riskLevel: "High", governanceTag: "H2R.Employee.Terminate" },
  { name: "h2r_create_position", domain: "h2r", entity: "Position", action: "create", description: "Create a position with authority tier", riskLevel: "Low", governanceTag: "H2R.Position.Create" },
  { name: "h2r_create_assignment", domain: "h2r", entity: "Assignment", action: "create", description: "Create an assignment in Planned state", riskLevel: "Low", governanceTag: "H2R.Assignment.Create" },
  { name: "h2r_activate_assignment", domain: "h2r", entity: "Assignment", action: "activate", description: "Activate a Planned assignment", riskLevel: "Medium", governanceTag: "H2R.Assignment.Activate" },
  { name: "h2r_complete_assignment", domain: "h2r", entity: "Assignment", action: "complete", description: "Complete an Active assignment", riskLevel: "Low", governanceTag: "H2R.Assignment.Complete" },
  { name: "h2r_cancel_assignment", domain: "h2r", entity: "Assignment", action: "cancel", description: "Cancel an assignment", riskLevel: "Medium", governanceTag: "H2R.Assignment.Cancel" },
  { name: "h2r_end_assignment", domain: "h2r", entity: "Assignment", action: "end", description: "End an assignment (alias for complete)", riskLevel: "Low", governanceTag: "H2R.Assignment.End" },
  { name: "h2r_issue_credential", domain: "h2r", entity: "Credential", action: "issue", description: "Issue a credential in Valid status", riskLevel: "Medium", governanceTag: "H2R.Credential.Issue" },
  { name: "h2r_expire_credential", domain: "h2r", entity: "Credential", action: "expire", description: "Expire a Valid credential", riskLevel: "Low", governanceTag: "H2R.Credential.Expire" },
  { name: "h2r_revoke_credential", domain: "h2r", entity: "Credential", action: "revoke", description: "Revoke a Valid credential", riskLevel: "High", governanceTag: "H2R.Credential.Revoke" },
  { name: "h2r_create_authority_rule", domain: "h2r", entity: "AuthorityRule", action: "create", description: "Create an authority approval rule", riskLevel: "High", governanceTag: "H2R.AuthorityRule.Create" },

  // ── INV ──────────────────────────────────────────────────────────────────
  { name: "inv_create_sku", domain: "inv", entity: "InventorySKU", action: "create", description: "Create an inventory SKU", riskLevel: "Low", governanceTag: "INV.SKU.Create" },
  { name: "inv_list_skus", domain: "inv", entity: "InventorySKU", action: "list", description: "List all inventory SKUs", riskLevel: "Low", governanceTag: "INV.SKU.List" },
  { name: "inv_create_organization", domain: "inv", entity: "InventoryOrganization", action: "create", description: "Create an inventory organization/warehouse", riskLevel: "Medium", governanceTag: "INV.Organization.Create" },
  { name: "inv_list_organizations", domain: "inv", entity: "InventoryOrganization", action: "list", description: "List all inventory organizations", riskLevel: "Low", governanceTag: "INV.Organization.List" },
  { name: "inv_post_movement", domain: "inv", entity: "InventoryMovement", action: "post", description: "Post an inventory movement (receipt/issue/adjustment/cost_update)", riskLevel: "Medium", governanceTag: "INV.Movement.Post" },
  { name: "inv_list_movements", domain: "inv", entity: "InventoryMovement", action: "list", description: "List all inventory movements", riskLevel: "Low", governanceTag: "INV.Movement.List" },
  { name: "inv_list_on_hand", domain: "inv", entity: "InventoryOnHand", action: "list", description: "List on-hand inventory by SKU and organization", riskLevel: "Low", governanceTag: "INV.OnHand.List" },
  { name: "inv_create_reservation", domain: "inv", entity: "InventoryReservation", action: "create", description: "Create an inventory reservation", riskLevel: "Low", governanceTag: "INV.Reservation.Create" },
  { name: "inv_list_reservations", domain: "inv", entity: "InventoryReservation", action: "list", description: "List inventory reservations", riskLevel: "Low", governanceTag: "INV.Reservation.List" },
  { name: "inv_release_reservation", domain: "inv", entity: "InventoryReservation", action: "release", description: "Release an inventory reservation", riskLevel: "Low", governanceTag: "INV.Reservation.Release" },
  { name: "inv_create_bin", domain: "inv", entity: "InventoryBin", action: "create", description: "Create an inventory bin", riskLevel: "Low", governanceTag: "INV.Bin.Create" },
  { name: "inv_list_bins", domain: "inv", entity: "InventoryBin", action: "list", description: "List inventory bins", riskLevel: "Low", governanceTag: "INV.Bin.List" },
  { name: "inv_putaway_to_bin", domain: "inv", entity: "InventoryBin", action: "putaway", description: "Put away stock to an inventory bin", riskLevel: "Medium", governanceTag: "INV.Bin.Putaway" },
  { name: "inv_pick_from_bin", domain: "inv", entity: "InventoryBin", action: "pick", description: "Pick stock from an inventory bin", riskLevel: "Medium", governanceTag: "INV.Bin.Pick" },
  { name: "inv_create_cycle_count", domain: "inv", entity: "InventoryCycleCount", action: "create", description: "Create an inventory cycle count", riskLevel: "Low", governanceTag: "INV.CycleCount.Create" },
  { name: "inv_list_cycle_counts", domain: "inv", entity: "InventoryCycleCount", action: "list", description: "List inventory cycle counts", riskLevel: "Low", governanceTag: "INV.CycleCount.List" },
  { name: "inv_record_cycle_count_line", domain: "inv", entity: "InventoryCycleCount", action: "recordLine", description: "Record a line item in a cycle count", riskLevel: "Medium", governanceTag: "INV.CycleCount.RecordLine" },
  { name: "inv_post_cycle_count", domain: "inv", entity: "InventoryCycleCount", action: "post", description: "Post a cycle count", riskLevel: "Medium", governanceTag: "INV.CycleCount.Post" },
  { name: "inv_create_lot", domain: "inv", entity: "InventoryLot", action: "create", description: "Create an inventory lot for tracked items", riskLevel: "Low", governanceTag: "INV.Lot.Create" },
  { name: "inv_list_lots", domain: "inv", entity: "InventoryLot", action: "list", description: "List inventory lots", riskLevel: "Low", governanceTag: "INV.Lot.List" },
  { name: "inv_consume_lot", domain: "inv", entity: "InventoryLot", action: "consume", description: "Consume an inventory lot", riskLevel: "Medium", governanceTag: "INV.Lot.Consume" },
  { name: "inv_create_serial", domain: "inv", entity: "InventorySerial", action: "create", description: "Create an inventory serial number", riskLevel: "Low", governanceTag: "INV.Serial.Create" },
  { name: "inv_list_serials", domain: "inv", entity: "InventorySerial", action: "list", description: "List inventory serials", riskLevel: "Low", governanceTag: "INV.Serial.List" },
  { name: "inv_consume_serial", domain: "inv", entity: "InventorySerial", action: "consume", description: "Consume an inventory serial", riskLevel: "Medium", governanceTag: "INV.Serial.Consume" },
  { name: "inv_issue_to_project", domain: "inv", entity: "InventoryMovement", action: "issueToProject", description: "Issue inventory to an active project WIP", riskLevel: "Medium", governanceTag: "INV.Movement.IssueToProject" },

  // ── BOM ──────────────────────────────────────────────────────────────────
  { name: "bom_create_bom", domain: "bom", entity: "BOMHeader", action: "create", description: "Create a BOM header in Draft status", riskLevel: "Medium", governanceTag: "BOM.Header.Create" },
  { name: "bom_list_boms", domain: "bom", entity: "BOMHeader", action: "list", description: "List BOM headers for an inventory organization", riskLevel: "Low", governanceTag: "BOM.Header.List" },
  { name: "bom_get_bom", domain: "bom", entity: "BOMHeader", action: "get", description: "Get a BOM header by ID", riskLevel: "Low", governanceTag: "BOM.Header.Get" },
  { name: "bom_add_component", domain: "bom", entity: "BOMComponent", action: "add", description: "Add a component line to a Draft BOM", riskLevel: "Medium", governanceTag: "BOM.Component.Add" },
  { name: "bom_list_components", domain: "bom", entity: "BOMComponent", action: "list", description: "List component lines for a BOM", riskLevel: "Low", governanceTag: "BOM.Component.List" },
  { name: "bom_activate_bom", domain: "bom", entity: "BOMHeader", action: "activate", description: "Activate a Draft BOM", riskLevel: "Medium", governanceTag: "BOM.Header.Activate" },

  // ── PROJ ─────────────────────────────────────────────────────────────────
  {
    name: "proj_create_project",
    domain: "proj",
    entity: "Project",
    action: "create",
    description: "Create a project in Draft status",
    riskLevel: "Low",
    governanceTag: "PROJ.Project.Create",
    inputSchema: {
      type: "object",
      required: [
        "name",
        "projectType",
        "budgetAmount",
        "defaultWIPAccountId",
        "defaultCloseAccountId",
        "projectManagerId",
        "organizationId",
        "startDate"
      ],
      properties: {
        projectId: { type: "string", description: "Optional project id; if omitted the system generates one" },
        name: { type: "string", description: "Project name" },
        description: { type: "string", description: "One-line project description" },
        projectType: {
          type: "string",
          enum: ["Internal", "Capital", "Billable", "Service"],
          description: "Project classification"
        },
        customerId: { type: "string", description: "Optional customer reference" },
        contractId: { type: "string", description: "Optional contract reference" },
        wbsId: { type: "string", description: "Optional work breakdown structure reference" },
        budgetAmount: { type: "number", description: "Total budget amount for the project" },
        defaultWIPAccountId: {
          type: "string",
          description: "Default WIP GL account",
          "x-lookup": "query/r2r_account"
        },
        defaultCloseAccountId: {
          type: "string",
          description: "Default close GL account",
          "x-lookup": "query/r2r_account"
        },
        startDate: { type: "string", description: "Project start date (YYYY-MM-DD)" },
        endDate: { type: "string", description: "Optional project end date (YYYY-MM-DD)" },
        projectManagerId: {
          type: "string",
          description: "Project manager employee id",
          "x-lookup": "query/h2r_employee"
        },
        organizationId: {
          type: "string",
          description: "Owning inventory organization",
          "x-lookup": "query/inv_organization"
        }
      }
    }
  },
  { name: "proj_list_projects", domain: "proj", entity: "Project", action: "list", description: "List all projects", riskLevel: "Low", governanceTag: "PROJ.Project.List" },
  { name: "proj_get_project", domain: "proj", entity: "Project", action: "get", description: "Get a project by ID", riskLevel: "Low", governanceTag: "PROJ.Project.Get" },
  { name: "proj_activate_project", domain: "proj", entity: "Project", action: "activate", description: "Activate a Draft project", riskLevel: "Medium", governanceTag: "PROJ.Project.Activate" },
  { name: "proj_hold_project", domain: "proj", entity: "Project", action: "hold", description: "Place an Active project on hold", riskLevel: "Low", governanceTag: "PROJ.Project.Hold" },
  { name: "proj_resume_project", domain: "proj", entity: "Project", action: "resume", description: "Resume an OnHold project", riskLevel: "Low", governanceTag: "PROJ.Project.Resume" },
  { name: "proj_complete_project", domain: "proj", entity: "Project", action: "complete", description: "Complete an Active or OnHold project", riskLevel: "High", governanceTag: "PROJ.Project.Complete" },
  { name: "proj_cancel_project", domain: "proj", entity: "Project", action: "cancel", description: "Cancel a project", riskLevel: "High", governanceTag: "PROJ.Project.Cancel" },
  { name: "proj_get_wip_summary", domain: "proj", entity: "ProjectWIP", action: "get", description: "Get WIP summary for a project", riskLevel: "Low", governanceTag: "PROJ.WIP.Get" },
  { name: "proj_assign_bom", domain: "proj", entity: "BOMAssignment", action: "create", description: "Assign a BOM to a project", riskLevel: "Medium", governanceTag: "PROJ.BOM.Assign" },
  { name: "proj_list_bom_assignments", domain: "proj", entity: "BOMAssignment", action: "list", description: "List BOM assignments for a project", riskLevel: "Low", governanceTag: "PROJ.BOM.List" },
  { name: "proj_post_labor_cost", domain: "proj", entity: "LaborEntry", action: "post", description: "Post labor cost to a project", riskLevel: "Medium", governanceTag: "PROJ.Labor.Post" },
  { name: "proj_list_labor_entries", domain: "proj", entity: "LaborEntry", action: "list", description: "List labor entries for a project", riskLevel: "Low", governanceTag: "PROJ.Labor.List" },
  { name: "proj_create_finished_item", domain: "proj", entity: "FinishedItem", action: "create", description: "Create a finished item from project WIP", riskLevel: "Medium", governanceTag: "PROJ.FinishedItem.Create" },
  { name: "proj_list_finished_items", domain: "proj", entity: "FinishedItem", action: "list", description: "List finished items for a project", riskLevel: "Low", governanceTag: "PROJ.FinishedItem.List" }
];
