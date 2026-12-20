const permission = (key, value, module, label, description, risk = "STANDARD") =>
  Object.freeze({ key, value, module, label, description, risk });

const STAFF_PERMISSION_CATALOG = Object.freeze([
  permission("EXPENSE_REQUESTS_CREATE", "expenses.requests.create", "EXPENSE_MANAGEMENT", "Submit own department expense requests", "Create and track only own operational funding requests; no global finance or wallet access."),
  permission("EXPENSE_REQUESTS_DEPARTMENT", "expenses.requests.department", "EXPENSE_MANAGEMENT", "View own department expense requests", "Global-scope designated department staff may view their own department history, not other departments or global financial reports.", "HIGH"),
  permission("EXPENSES_VIEW", "expenses.view", "EXPENSE_MANAGEMENT", "View company expenses", "Explicit access to company operating expenses; no customer wallet authority.", "HIGH"),
  permission("EXPENSES_CREATE", "expenses.create", "EXPENSE_MANAGEMENT", "Create company expenses", "Submit evidenced company expense requests; cannot approve own requests.", "HIGH"),
  permission("EXPENSES_UPDATE", "expenses.update", "EXPENSE_MANAGEMENT", "Edit submitted expenses", "Audited edits to submitted or rejected requests only.", "HIGH"),
  permission("EXPENSES_APPROVE", "expenses.approve", "EXPENSE_MANAGEMENT", "Review company expenses", "Approve or reject another submitter's expense at an assigned approval step.", "HIGH"),
  permission("EXPENSES_PAY", "expenses.pay", "EXPENSE_MANAGEMENT", "Record company expense payments", "Record an externally completed company payment; does not execute payments or debit wallets.", "HIGH"),
  permission("EXPENSES_CATEGORIES", "expenses.manage_categories", "EXPENSE_MANAGEMENT", "Manage expense categories", "Create, edit and deactivate expense categories without deleting history."),
  permission("EXPENSES_VENDORS", "expenses.manage_vendors", "EXPENSE_MANAGEMENT", "Manage expense vendors", "Create, edit and deactivate company expense vendors.", "HIGH"),
  permission("EXPENSES_POLICY", "expenses.manage_policy", "EXPENSE_MANAGEMENT", "Configure expense approvals", "Head Office-controlled explicit expense approval hierarchy; self-approval remains prohibited.", "HIGH"),
  permission("EXPENSES_DOCUMENTS", "expenses.documents", "EXPENSE_MANAGEMENT", "Access expense evidence", "Upload with creation authority and privately view or download expense receipts and invoices.", "HIGH"),
  permission("EXPENSES_AUDIT", "expenses.audit", "EXPENSE_MANAGEMENT", "View expense audit history", "Read immutable expense events and previous/new recorded values.", "HIGH"),
  permission("EXPENSES_EXPORT", "expenses.export", "EXPENSE_MANAGEMENT", "Export expense reports", "Export authorized company expense reports to PDF and Excel.", "HIGH"),
  permission("EXPENSES_CANCEL", "expenses.cancel", "EXPENSE_MANAGEMENT", "Cancel or reverse expense records", "Audited cancellation or external reversal recording; never refunds customer funds.", "HIGH"),
  permission("EXPENSES_EXCEPTION", "expenses.evidence_exception", "EXPENSE_MANAGEMENT", "Authorize expense evidence exceptions", "Record a specific documented exception when original supporting evidence is unavailable.", "HIGH"),
  permission("OPERATIONS_VIRTUAL_ACCOUNTS_VIEW", "operations.virtual_accounts.view", "OPERATIONS", "View virtual account operations", "Global Operations Manager account directory and generation history; no wallet authority.", "HIGH"),
  permission("OPERATIONS_VIRTUAL_ACCOUNTS_GENERATE", "operations.virtual_accounts.generate", "OPERATIONS", "Generate eligible customer virtual accounts", "Explicit Operations Manager grant; existing account preservation and uncertain-attempt protections remain mandatory.", "HIGH"),
  permission("OPERATIONS_VIRTUAL_ACCOUNTS_BULK", "operations.virtual_accounts.bulk", "OPERATIONS", "Run controlled virtual account batches", "Confirmed, audited background jobs for eligible customers; no replay of unknown provider outcomes.", "HIGH"),
  permission("OPERATIONS_STAFF_MANAGE", "operations.staff.manage", "OPERATIONS", "Manage subordinate Operations staff", "Create and manage canonical Zonal, State and approved Support accounts only; cannot grant Head Office or peer Operations authority.", "HIGH"),
  permission("OPERATIONS_EXECUTIVE_VIEW", "operations.executive.view", "OPERATIONS", "View authorized Head Office dashboard metrics", "Read-only global Operations dashboard, including authorized customer wallet aggregates; no wallet mutation or settings authority.", "HIGH"),
  permission("ENTERPRISE_DEVICES_VIEW", "enterprise.devices.view", "ENTERPRISE_DEVICES", "View enterprise devices", "Read company device inventory and audited identifiers."),
  permission("ENTERPRISE_DEVICES_MANAGE", "enterprise.devices.manage", "ENTERPRISE_DEVICES", "Manage enterprise devices", "Register, assign, retire and configure company devices.", "PRIVILEGED"),
  permission("ENTERPRISE_DEVICES_ENROLL", "enterprise.devices.enroll", "ENTERPRISE_DEVICES", "Enroll enterprise companions", "Issue single-use enrollment and revoke device access.", "PRIVILEGED"),
  permission("BUSINESS_NETWORK_VIEW", "business_network.view", "BUSINESS_NETWORK", "View Business Network", "Read retail Agent and SME Merchant records within the verified management scope.", "PRIVILEGED"),
  permission("BUSINESS_NETWORK_MANAGE", "business_network.manage", "BUSINESS_NETWORK", "Manage Business Network", "Head Office application review and business configuration; no wallet or bank authority.", "HIGH"),
  permission("BUSINESS_NETWORK_EXPORT", "business_network.export", "BUSINESS_NETWORK", "Export Business Network reports", "Export business transactions within the verified management scope.", "PRIVILEGED"),
  permission("EXECUTIVE_CONTROL_CENTER_VIEW", "executive.control_center.view", "ADMINISTRATION", "View Executive Control Center", "Explicit global staff grant with existing customer and transaction read permissions; no payment authority.", "HIGH"),
  permission("EXECUTIVE_CONTROL_CENTER_EXPORT", "executive.control_center.export", "ADMINISTRATION", "Export executive reports", "Read-only aggregate reports; financial exports additionally require existing Head Office finance access.", "HIGH"),
  permission("MARKETING_VIEW", "marketing.view", "MARKETING", "View Marketing department", "Read evidence-based acquisition and campaign reports; no customer wallet access."),
  permission("MARKETING_CUSTOMER_INTELLIGENCE_VIEW", "marketing.customer_intelligence.view", "MARKETING", "View customer intelligence", "Read scoped customer segments and safe transaction activity; no wallet or payment authority.", "PRIVILEGED"),
  permission("MARKETING_CUSTOMER_INTELLIGENCE_EXPORT", "marketing.customer_intelligence.export", "MARKETING", "Export segmented customer contacts", "Export scoped customer names, phone numbers and emails only; does not grant message dispatch or imply consent.", "PRIVILEGED"),
  permission("MARKETING_CAMPAIGNS_MANAGE", "marketing.campaigns.manage", "MARKETING", "Manage marketing campaigns", "Create, edit, pause and complete campaigns."),
  permission("MARKETING_TEAM_MANAGE", "marketing.team.manage", "MARKETING", "Manage marketing team", "Manage lower-level marketing officers and tasks only.", "PRIVILEGED"),
  permission("MARKETING_REPORTS_MANAGE", "marketing.reports.manage", "MARKETING", "Submit marketing reports", "Submit evidenced reports, proposals and attendance."),
  permission("MARKETING_BUDGETS_SUBMIT", "marketing.budgets.submit", "MARKETING", "Submit marketing budgets and expenses", "Does not authorize payment or approval."),
  permission("MARKETING_BUDGETS_APPROVE", "marketing.budgets.approve", "MARKETING", "Approve marketing allocations", "Head Office only; never approve own requests or modify wallets.", "PRIVILEGED"),
  permission("MARKETING_CONTENT_MANAGE", "marketing.content.manage", "MARKETING", "Manage marketing materials", "Private uploads, calendar and actual publication records."),
  permission("MARKETING_CONTENT_APPROVE", "marketing.content.approve", "MARKETING", "Review marketing content and reports", "Approve another submitter's content and reports.", "PRIVILEGED"),
  permission("MARKETING_OWNER_OVERRIDE_APPROVE", "marketing.owner_override.approve", "MARKETING", "Owner override approval of own marketing content", "Explicit grant on the owner's dedicated active global Administration role only. Requires reason and confirmation; never publishes or authorizes spending.", "CRITICAL"),
  permission("MARKETING_ATTRIBUTION_MANAGE", "marketing.attribution.manage", "MARKETING", "Confirm evidenced acquisition", "Create immutable evidenced attribution; not all registrations.", "PRIVILEGED"),
  permission("MARKETING_TARGETS_MANAGE", "marketing.targets.manage", "MARKETING", "Set marketing performance targets", "Head Office-only performance target configuration."),
  permission("MARKETING_EXPORT", "marketing.export", "MARKETING", "Export marketing reports", "Bounded PDF/Excel exports without customer contact data."),
  permission("MARKETING_AUDIT", "marketing.audit", "MARKETING", "View marketing activity history", "Read department audit history."),
  permission("OPERATIONS_REFUND", "operations.refund", "OPERATIONS", "Execute eligible Operations refunds", "Explicit GLOBAL Operations Manager grant only; atomic custody and duplicate protection remain mandatory.", "CRITICAL"),
  permission("OPERATIONS_CUSTOMERS_MANAGE", "operations.customers.manage", "OPERATIONS", "Suspend and restore operational customer holds", "Requires reason; restore only holds imposed through this workflow.", "HIGH"),
  permission("OPERATIONS_SERVICES_CONTROL", "operations.services.control", "OPERATIONS", "Pause ordinary service admissions", "Existing non-protected feature controls only; no provider settings or prices.", "HIGH"),
  permission("OPERATIONS_REPORTS_EXPORT", "operations.reports.export", "OPERATIONS", "Export operational financial reports", "Bounded recorded aggregates; no credentials or customer account details."),
  permission("OPERATIONS_STAFF_VIEW", "operations.staff.view", "OPERATIONS", "View staff operational activity", "Read-only staff history; not role or credential administration."),
  permission("VIEW_ACCOUNT_RECOVERY", "VIEW_ACCOUNT_RECOVERY", "CUSTOMER_SECURITY", "View account recovery", "Explicit Head Office-only recovery diagnostics; never granted by wildcard.", "CRITICAL"),
  permission("INITIATE_PASSWORD_RESET", "INITIATE_PASSWORD_RESET", "CUSTOMER_SECURITY", "Initiate customer password recovery", "Head Office-only verified customer recovery with fresh authentication.", "CRITICAL"),
  permission("UNLOCK_CUSTOMER_ACCOUNT", "UNLOCK_CUSTOMER_ACCOUNT", "CUSTOMER_SECURITY", "Unlock ordinary login failures", "Never overrides security, fraud or compliance restrictions.", "CRITICAL"),
  permission("INITIATE_PIN_RECOVERY", "INITIATE_PIN_RECOVERY", "CUSTOMER_SECURITY", "Initiate customer PIN recovery", "Head Office-only verified email plus customer password; customer sets PIN.", "CRITICAL"),
  permission("VIEW_RECOVERY_AUDIT_LOG", "VIEW_RECOVERY_AUDIT_LOG", "CUSTOMER_SECURITY", "View recovery audit", "Head Office-only tamper-evident recovery history.", "CRITICAL"),
  permission("OPERATIONS_WORKSPACE_VIEW", "operations.workspace.view", "SUPPORT", "Operations workspace", "Read operational monitoring and investigate complaints; no financial adjustments."),
  permission("SUPPORT_WORKSPACE_VIEW", "support.workspace.view", "SUPPORT", "Support workspace", "Search customers and investigate complaints; no financial adjustments."),
  permission("DASHBOARD_VIEW", "dashboard.view", "DASHBOARD", "View dashboard", "View Admin dashboard summaries."),
  permission("STAFF_CREATE", "staff.create", "STAFF", "Create staff", "Create internal staff accounts.", "PRIVILEGED"),
  permission("STAFF_VIEW", "staff.view", "STAFF", "View staff", "View internal staff accounts."),
  permission("STAFF_UPDATE", "staff.update", "STAFF", "Update staff", "Update internal staff details.", "PRIVILEGED"),
  permission("STAFF_SUSPEND", "staff.suspend", "STAFF", "Suspend staff", "Suspend or reactivate staff accounts.", "PRIVILEGED"),
  permission("STAFF_ASSIGN_ROLE", "staff.assign_role", "STAFF", "Assign staff roles", "Assign an active role to internal staff.", "PRIVILEGED"),
  permission("STAFF_RESET_PASSWORD", "staff.reset_password", "STAFF", "Reset staff passwords", "Issue a temporary password and revoke existing staff sessions.", "CRITICAL"),
  permission("ROLES_CREATE", "roles.create", "ROLES", "Create roles", "Create non-system staff roles.", "PRIVILEGED"),
  permission("ROLES_VIEW", "roles.view", "ROLES", "View roles", "View roles and the permission catalog."),
  permission("ROLES_UPDATE", "roles.update", "ROLES", "Update roles", "Edit role details.", "PRIVILEGED"),
  permission("ROLES_DELETE", "roles.delete", "ROLES", "Delete roles", "Delete unused non-system roles.", "CRITICAL"),
  permission("ROLES_ASSIGN_PERMISSIONS", "roles.assign_permissions", "ROLES", "Assign permissions", "Change permissions granted by a role.", "CRITICAL"),
  permission("ROLES_ENABLE", "roles.enable", "ROLES", "Enable or disable roles", "Change whether a role can be assigned.", "PRIVILEGED"),
  permission("USERS_CREATE", "users.create", "USERS", "Create managed users", "Create users allowed by the actor hierarchy.", "PRIVILEGED"),
  permission("USERS_VIEW", "users.view", "USERS", "View users", "View users within the actor data scope."),
  permission("CUSTOMERS_EXPORT", "customers.export", "USERS", "Export customer contacts", "Download, share or print customer names, phone numbers and emails within the actor data scope.", "PRIVILEGED"),
  permission("USERS_UPDATE", "users.update", "USERS", "Update users", "Update users within the actor data scope.", "PRIVILEGED"),
  permission("USERS_CONTACT_CORRECT", "users.contacts.correct", "USERS", "Correct customer contacts", "Directly correct customer contacts as unverified after administrator reauthentication. Requires explicit assignment.", "CRITICAL"),
  permission("USERS_SUSPEND", "users.suspend", "USERS", "Suspend users", "Suspend or reactivate users within scope.", "PRIVILEGED"),
  permission("USERS_BLOCK", "users.block", "USERS", "Block users", "Block users within scope.", "CRITICAL"),
  permission("USERS_DELETE", "users.delete", "USERS", "Safely delete users", "Disable an account while preserving financial records.", "CRITICAL"),
  permission("HIERARCHY_MANAGE", "hierarchy.manage", "USERS", "Manage hierarchy assignments", "Assign and reassign operational reporting relationships without changing user roles.", "CRITICAL"),
  permission("PRIVACY_VIEW", "privacy.view", "PRIVACY", "View privacy requests", "View customer privacy and account-deletion requests."),
  permission("PRIVACY_MANAGE", "privacy.manage", "PRIVACY", "Manage privacy requests", "Review and resolve customer privacy and account-deletion requests.", "CRITICAL"),
  permission("CUSTOMER360_VIEW", "customer360.view", "CUSTOMER_360", "View Customer 360", "Search customers and view the safe Customer 360 profile."),
  permission("CUSTOMER360_FINANCIAL", "customer360.financial", "CUSTOMER_360", "View Customer 360 finances", "View read-only customer wallet and transaction summaries.", "PRIVILEGED"),
  permission("CUSTOMER360_KYC", "customer360.kyc", "CUSTOMER_360", "View Customer 360 identity", "View masked customer KYC and identity-verification details.", "PRIVILEGED"),
  permission("CUSTOMER360_SECURITY", "customer360.security", "CUSTOMER_360", "View Customer 360 security", "View defensible customer security and risk signals.", "PRIVILEGED"),
  permission("TRANSACTIONS_VIEW", "transactions.view", "TRANSACTIONS", "View transactions", "View transactions within the actor data scope."),
  permission("REFERRALS_VIEW", "referrals.view", "REFERRALS", "View referrals", "View privacy-safe referral qualification and reward records."),
  permission("EDUPAY_VIEW", "edupay.view", "EDUPAY", "View EduPay", "View EduPay parents, schools, plans and reports."),
  permission("EDUPAY_MANAGE", "edupay.manage", "EDUPAY", "Manage EduPay", "Review schools, fees, settlements, repayments and EduPay settings.", "CRITICAL"),
  permission("EDUPAY_PRIVATE_ASSETS_VIEW", "edupay.school.private_assets.view", "EDUPAY", "View private school assets", "Access school logos and supporting documents."),
  permission("EDUPAY_SETTLEMENT_ACCOUNT_MANAGE", "edupay.settlement_account.manage", "EDUPAY", "Manage EduPay settlement accounts", "Create and update school settlement-account details."),
  permission("EDUPAY_SETTLEMENT_ACCOUNT_VERIFY", "edupay.settlement_account.verify", "EDUPAY", "Verify EduPay settlement accounts", "Verify school settlement accounts through the provider."),
  permission("EDUPAY_SETTLEMENT_PROCESS", "edupay.settlement.process", "EDUPAY", "Process EduPay settlements", "Process, reconcile and recover provider settlements."),
  permission("TRANSACTIONS_EXPORT", "transactions.export", "TRANSACTIONS", "Export transactions", "Export permitted transaction records.", "PRIVILEGED"),
  permission("TRANSACTIONS_REVERSE", "transactions.reverse", "TRANSACTIONS", "Reverse transactions", "Perform supported transaction reversals.", "CRITICAL"),
  permission("TRANSACTIONS_REQUERY", "transactions.requery", "TRANSACTIONS", "Requery transactions", "Requery ambiguous provider transactions.", "CRITICAL"),
  permission("TRANSACTION_INTELLIGENCE_VIEW", "transaction_intelligence.view", "TRANSACTION_INTELLIGENCE", "View Transaction Intelligence", "Search and investigate permitted transaction records."),
  permission("TRANSACTION_INTELLIGENCE_REQUERY", "transaction_intelligence.requery", "TRANSACTION_INTELLIGENCE", "Requery in Transaction Intelligence", "Query an existing provider transaction status without creating a new purchase.", "CRITICAL"),
  permission("TRANSACTION_INTELLIGENCE_RECONCILE", "transaction_intelligence.reconcile", "TRANSACTION_INTELLIGENCE", "Reconcile transactions", "Apply only supported ledger-safe reconciliation decisions.", "CRITICAL"),
  permission("TRANSACTION_INTELLIGENCE_EXPORT", "transaction_intelligence.export", "TRANSACTION_INTELLIGENCE", "Export reconciliation results", "Export masked permitted reconciliation records.", "PRIVILEGED"),
  permission("TRANSACTION_INTELLIGENCE_PROVIDER_HEALTH", "transaction_intelligence.provider_health", "TRANSACTION_INTELLIGENCE", "View provider health", "View provider health calculated from observed transaction outcomes.", "PRIVILEGED"),
  permission("FRAUD_RISK_VIEW", "fraud_risk.view", "FRAUD_RISK", "View Fraud & Risk", "View durable fraud-risk alerts and observed risk metrics.", "PRIVILEGED"),
  permission("FRAUD_RISK_INVESTIGATE", "fraud_risk.investigate", "FRAUD_RISK", "Investigate fraud risk", "Evaluate evidence and add investigation notes.", "PRIVILEGED"),
  permission("FRAUD_RISK_ASSIGN", "fraud_risk.assign", "FRAUD_RISK", "Assign fraud risk cases", "Assign fraud-risk alerts within the authorized scope.", "PRIVILEGED"),
  permission("FRAUD_RISK_RESOLVE", "fraud_risk.resolve", "FRAUD_RISK", "Resolve fraud risk cases", "Change fraud-risk case status with an audit reason.", "CRITICAL"),
  permission("FRAUD_RISK_RULES_MANAGE", "fraud_risk.rules.manage", "FRAUD_RISK", "Manage fraud-risk rules", "Version and enable conservative fraud-risk monitoring rules.", "CRITICAL"),
  permission("FRAUD_RISK_EXPORT", "fraud_risk.export", "FRAUD_RISK", "Export fraud-risk alerts", "Export masked fraud-risk records.", "PRIVILEGED"),
  permission("FRAUD_RISK_RESTRICT", "fraud_risk.restrict", "FRAUD_RISK", "Restrict fraud risk", "Reserved for a future supported restriction workflow.", "CRITICAL"),
  permission("WALLETS_VIEW", "wallets.view", "WALLETS", "View wallets", "View permitted wallet records."),
  permission("WALLETS_FUND", "wallets.fund", "WALLETS", "Fund wallets", "Approve supported wallet funding.", "CRITICAL"),
  permission("WALLETS_ADJUST", "wallets.adjust", "WALLETS", "Adjust wallets", "Post audited wallet adjustments.", "CRITICAL"),
  permission("CASHBACK_CREDIT", "cashback.credit", "WALLETS", "Credit manual cashback", "Issue audited, idempotent credits to the separate Cashback Wallet. Global Head Office only.", "CRITICAL"),
  permission("WALLETS_FREEZE", "wallets.freeze", "WALLETS", "Freeze wallets", "Apply supported wallet restrictions.", "CRITICAL"),
  permission("FUNDING_VIEW", "funding.view", "FUNDING", "View funding", "View manual funding requests."),
  permission("FUNDING_APPROVE", "funding.approve", "FUNDING", "Approve funding", "Approve or reject manual funding requests.", "CRITICAL"),
  permission("WITHDRAWALS_VIEW", "withdrawals.view", "WITHDRAWALS", "View withdrawals", "View customer and operational withdrawal requests."),
  permission("WITHDRAWALS_APPROVE", "withdrawals.approve", "WITHDRAWALS", "Approve withdrawals", "Approve, reject, or mark withdrawals paid.", "CRITICAL"),
  permission("FINANCE_VIEW", "finance.view", "FINANCE", "View finance controls", "View financial operations and controls."),
  permission("FINANCE_RECONCILE", "finance.reconcile", "FINANCE", "Reconcile finance", "Perform supported reconciliation actions.", "CRITICAL"),
  permission("TRANSACTIONS_REFUND", "transactions.refund", "FINANCE", "Refund verified failed transactions", "Head Office only: return a verified original wallet debit after authoritative failure evidence.", "CRITICAL"),
  permission("FINANCE_EXPORT", "finance.export", "FINANCE", "Export finance data", "Export permitted financial reports.", "PRIVILEGED"),
  permission("FINANCE_APPROVE", "finance.approve", "FINANCE", "Approve financial actions", "Approve high-risk financial operations.", "CRITICAL"),
  permission("DELIVERY_VIEW", "delivery.view", "DELIVERY", "View deliveries", "View deliveries and available riders."),
  permission("DELIVERY_ASSIGN", "delivery.assign", "DELIVERY", "Assign riders", "Assign and unassign riders.", "PRIVILEGED"),
  permission("DELIVERY_UPDATE", "delivery.update", "DELIVERY", "Update deliveries", "Update delivery status and price.", "PRIVILEGED"),
  permission("DELIVERY_CANCEL", "delivery.cancel", "DELIVERY", "Cancel deliveries", "Cancel supported delivery requests.", "PRIVILEGED"),
  permission("RIDERS_VIEW", "riders.view", "DELIVERY", "View riders", "View delivery-rider accounts."),
  permission("RIDERS_MANAGE", "riders.manage", "DELIVERY", "Manage riders", "Create and update rider accounts.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_VIEW", "delivery_center.view", "DELIVERY", "View Delivery Management Center", "Access the territory-scoped Delivery Management Center dashboard."),
  permission("DELIVERY_CENTER_ORDERS_CREATE", "delivery_center.orders.create", "DELIVERY", "Create offline delivery orders", "Create office, phone, and walk-in delivery orders within assigned territory.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_ORDERS_MANAGE", "delivery_center.orders.manage", "DELIVERY", "Manage delivery operations", "Edit, assign, reassign, reschedule, update status, POD, and cancel territory orders.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_PAYMENTS_CONFIRM", "delivery_center.payments.confirm", "DELIVERY", "Confirm offline delivery payments", "Manually verify Cash, POS, and Bank Transfer collections with reference evidence; never debits customer wallets.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_RIDERS_MANAGE", "delivery_center.riders.manage", "DELIVERY", "Manage territory delivery riders", "Register, verify, manage documents, availability, and settlements for territory riders.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_PRICING_MANAGE", "delivery_center.pricing.manage", "DELIVERY", "Configure delivery pricing", "Configure approved delivery pricing tiers when explicitly authorized by Head Office.", "CRITICAL"),
  permission("DELIVERY_CENTER_FINANCE_VIEW", "delivery_center.finance.view", "DELIVERY", "View delivery financial records", "View territory delivery revenue, collections, rider/company shares, expenses, and net profit.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_EXPENSES_MANAGE", "delivery_center.expenses.manage", "DELIVERY", "Record delivery expenses & reconciliation", "Record fuel/maintenance/operational expenses and daily cash reconciliation.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_REPORTS_EXPORT", "delivery_center.reports.export", "DELIVERY", "Export delivery reports", "Generate and export CSV/printable delivery reports within assigned territory.", "PRIVILEGED"),
  permission("DELIVERY_CENTER_SUPPORT_MANAGE", "delivery_center.support.manage", "DELIVERY", "Manage delivery customer support", "Search delivery orders, log complaints, missing/damaged parcels, and resolve/escalate cases."),
  permission("DELIVERY_CENTER_MANAGERS_MANAGE", "delivery_center.managers.manage", "DELIVERY", "Manage Delivery Managers", "Head Office control to create, deactivate, and assign territories for Delivery Managers.", "CRITICAL"),
  permission("MARKETPLACE_VIEW", "marketplace.view", "MARKETPLACE", "View marketplace", "View marketplace moderation queues."),
  permission("MARKETPLACE_MODERATE", "marketplace.moderate", "MARKETPLACE", "Moderate marketplace", "Approve, reject, or suspend marketplace products.", "PRIVILEGED"),
  permission("MARKETPLACE_COMMISSIONS_MANAGE", "marketplace.commissions.manage", "MARKETPLACE", "Configure Marketplace commissions", "Head Office-only commission and delivery policy changes, with explicit confirmation and audit history.", "CRITICAL"),
  permission("SOLAR_VIEW", "solar.view", "SOLAR", "View Solar", "View Solar packages, applications, finance, and reports."),
  permission("SOLAR_MANAGE", "solar.manage", "SOLAR", "Manage Solar", "Manage Solar packages, applications, assignments, and recovery.", "PRIVILEGED"),
  permission("PHONE_FINANCING_VIEW", "phone_financing.view", "PHONE_FINANCING", "View phone financing", "View phone products, applications, devices, and finance."),
  permission("PHONE_FINANCING_MANAGE", "phone_financing.manage", "PHONE_FINANCING", "Manage phone financing", "Manage products, applications, officers, inventory, and handover.", "PRIVILEGED"),
  permission("EMPOWERMENT_VIEW", "empowerment.view", "EMPOWERMENT", "View empowerment", "View programs, beneficiaries, and reports."),
  permission("EMPOWERMENT_MANAGE", "empowerment.manage", "EMPOWERMENT", "Manage empowerment", "Manage organizations, funding, and disbursements.", "CRITICAL"),
  permission("ORGANIZATIONS_VIEW", "organizations.view", "ORGANIZATIONS", "View organizations", "View organization records and reports."),
  permission("ORGANIZATIONS_DOCUMENTS_VIEW", "organizations.documents.view", "ORGANIZATIONS", "View organization documents", "View private organization KYB document metadata and previews.", "PRIVILEGED"),
  permission("ORGANIZATIONS_REVIEW", "organizations.review", "ORGANIZATIONS", "Review organizations", "Review organization onboarding.", "PRIVILEGED"),
  permission("ORGANIZATIONS_STATUS_MANAGE", "organizations.status.manage", "ORGANIZATIONS", "Manage organization status", "Approve, reject, suspend, or verify organizations.", "CRITICAL"),
  permission("ORGANIZATIONS_WALLET_MANAGE", "organizations.wallet.manage", "ORGANIZATIONS", "Manage organization wallets", "Manage organization wallet status.", "CRITICAL"),
  permission("ORGANIZATIONS_WITHDRAWALS_VIEW", "organizations.withdrawals.view", "ORGANIZATIONS", "View organization withdrawals", "View organization treasury withdrawals."),
  permission("ORGANIZATIONS_WITHDRAWALS_REVIEW", "organizations.withdrawals.review", "ORGANIZATIONS", "Review organization withdrawals", "Approve or reject organization treasury withdrawals.", "CRITICAL"),
  permission("ORGANIZATIONS_SETTLEMENT_ACCOUNTS_VIEW", "organizations.settlement_accounts.view", "ORGANIZATIONS", "View settlement accounts", "View organization settlement account submissions."),
  permission("ORGANIZATIONS_SETTLEMENT_ACCOUNTS_REVIEW", "organizations.settlement_accounts.review", "ORGANIZATIONS", "Review settlement accounts", "Approve or reject organization settlement accounts.", "CRITICAL"),
  permission("ORGANIZATIONS_TREASURY_MANAGE", "organizations.treasury.manage", "ORGANIZATIONS", "Manage treasury configuration", "Configure organization treasury limits and authorization.", "CRITICAL"),
  permission("ORGANIZATIONS_MEMBERS_VIEW", "organizations.members.view", "ORGANIZATIONS", "View organization members", "View organization members within scope."),
  permission("ORGANIZATIONS_PAYMENTS_VIEW", "organizations.payments.view", "ORGANIZATIONS", "View organization payments", "View organization payments within scope."),
  permission("ORGANIZATIONS_AUDIT_VIEW", "organizations.audit.view", "ORGANIZATIONS", "View organization audit", "View organization audit records."),
  permission("AMANA_VIEW", "amana.view", "AMANA", "View Amana", "View Amana orders and fulfilment evidence."),
  permission("AMANA_MANAGE", "amana.manage", "AMANA", "Manage Amana", "Review, fund, and complete Amana orders.", "CRITICAL"),
  permission("AIRTIME_TO_CASH_VIEW", "airtime_to_cash.view", "AIRTIME_TO_CASH", "View airtime-to-cash", "View airtime-to-cash requests."),
  permission("AIRTIME_TO_CASH_MANAGE", "airtime_to_cash.manage", "AIRTIME_TO_CASH", "Manage airtime-to-cash", "Approve or reject airtime-to-cash requests.", "CRITICAL"),
  permission("SUPPORT_VIEW", "support.view", "SUPPORT", "View support", "View customer support tickets."),
  permission("SUPPORT_CREATE", "support.create", "SUPPORT", "Create support cases", "Create supported internal support cases."),
  permission("SUPPORT_ASSIGN", "support.assign", "SUPPORT", "Assign support", "Assign tickets to permitted staff.", "PRIVILEGED"),
  permission("SUPPORT_RESOLVE", "support.resolve", "SUPPORT", "Resolve support", "Reply, add notes, and update ticket status.", "PRIVILEGED"),
  permission("KYC_VIEW", "kyc.view", "KYC", "View KYC", "View identity-verification submissions."),
  permission("KYC_APPROVE", "kyc.approve", "KYC", "Approve KYC", "Approve identity-verification submissions.", "CRITICAL"),
  permission("KYC_REJECT", "kyc.reject", "KYC", "Reject KYC", "Reject identity-verification submissions.", "PRIVILEGED"),
  permission("TRUST_VIEW", "trust.view", "TRUST", "View trust controls", "View trust profiles, deals, and disputes."),
  permission("TRUST_RESOLVE", "trust.resolve", "TRUST", "Resolve trust disputes", "Resolve protected-deal disputes.", "CRITICAL"),
  permission("TRUST_RESTRICT", "trust.restrict", "TRUST", "Restrict trust profiles", "Apply trust-profile restrictions.", "CRITICAL"),
  permission("BUSINESS_PARTNERS_VIEW", "business_partners.view", "BUSINESS_PARTNERS", "View Business Partners", "View distributor Business Partner records."),
  permission("BUSINESS_PARTNERS_CREATE", "business_partners.create", "BUSINESS_PARTNERS", "Create Business Partners", "Create distributor Business Partner accounts.", "PRIVILEGED"),
  permission("BUSINESS_PARTNERS_UPDATE", "business_partners.update", "BUSINESS_PARTNERS", "Update Business Partners", "Update distributor Business Partner accounts.", "PRIVILEGED"),
  permission("BUSINESS_PARTNERS_STATUS", "business_partners.status", "BUSINESS_PARTNERS", "Change partner status", "Enable or disable distributor Business Partners.", "PRIVILEGED"),
  permission("BUSINESS_PARTNERS_ASSIGN", "business_partners.assign", "BUSINESS_PARTNERS", "Assign partner work", "Assign officers and applications to distributor Business Partners.", "PRIVILEGED"),
  permission("BUSINESS_PARTNERS_CUSTOMERS_VIEW", "business_partners.customers.view", "BUSINESS_PARTNERS", "View partner customers", "View masked customers belonging to a distributor Business Partner."),
  permission("BUSINESS_PARTNERS_OFFICERS_VIEW", "business_partners.officers.view", "BUSINESS_PARTNERS", "View partner officers", "View officers belonging to a distributor Business Partner."),
  permission("BUSINESS_PARTNERS_TRANSACTIONS_VIEW", "business_partners.transactions.view", "BUSINESS_PARTNERS", "View partner transactions", "View masked transactions belonging to a distributor Business Partner."),
  permission("BUSINESS_PARTNERS_COMMISSIONS_VIEW", "business_partners.commissions.view", "BUSINESS_PARTNERS", "View partner commissions", "View distributor commission ledger and aggregates."),
  permission("BUSINESS_PARTNERS_TARGETS_VIEW", "business_partners.targets.view", "BUSINESS_PARTNERS", "View partner targets", "View distributor target configuration."),
  permission("BUSINESS_PARTNERS_BONUSES_VIEW", "business_partners.bonuses.view", "BUSINESS_PARTNERS", "View partner bonuses", "View recorded distributor bonus history."),
  permission("BUSINESS_PARTNERS_LIABILITIES_VIEW", "business_partners.liabilities.view", "BUSINESS_PARTNERS", "View partner liabilities", "View calculated distributor commission liabilities."),
  permission("BUSINESS_PARTNERS_AUDIT_VIEW", "business_partners.audit.view", "BUSINESS_PARTNERS", "View partner audit", "View distributor-specific audit records."),
  permission("PARTNER_API_VIEW", "partner_api.view", "PARTNER_API", "View API partners", "View API-client Partners and usage."),
  permission("PARTNER_API_MANAGE", "partner_api.manage", "PARTNER_API", "Manage API partners", "Manage API-client Partner status, limits, and credentials.", "CRITICAL"),
  permission("PARTNER_API_RECONCILE", "partner_api.reconcile", "PARTNER_API", "Reconcile API purchases", "Requery and resolve eligible API Partner purchases.", "CRITICAL"),
  permission("COMMISSIONS_VIEW", "commissions.view", "COMMISSIONS", "View commissions", "View product and partner commission settings."),
  permission("COMMISSIONS_MANAGE", "commissions.manage", "COMMISSIONS", "Manage commissions", "Change product commission settings.", "CRITICAL"),
  permission("NOTIFICATIONS_VIEW", "notifications.view", "COMMUNICATIONS", "View communication history", "View notification and email delivery history."),
  permission("CALLS_VIEW", "calls.view", "COMMUNICATIONS", "View call metadata", "View read-only customer call metadata."),
  permission("NOTIFICATIONS_CREATE", "notifications.create", "COMMUNICATIONS", "Create notifications", "Create targeted customer notifications.", "PRIVILEGED"),
  permission("NOTIFICATIONS_SEND", "notifications.send", "COMMUNICATIONS", "Send broadcasts", "Send notification or email broadcasts.", "CRITICAL"),
  permission("COMMUNICATIONS_VIEW", "communications.view", "COMMUNICATIONS", "View communications", "Open the Admin communications workspace."),
  permission("ANNOUNCEMENTS_VIEW", "announcements.view", "COMMUNICATIONS", "View announcements", "View in-app announcements and delivery metrics."),
  permission("ANNOUNCEMENTS_SUMMARY", "announcements.summary", "COMMUNICATIONS", "View announcement summary", "View aggregate in-app announcement metrics."),
  permission("ANNOUNCEMENTS_CREATE", "announcements.create", "COMMUNICATIONS", "Create announcements", "Create in-app announcements.", "PRIVILEGED"),
  permission("ANNOUNCEMENTS_UPDATE", "announcements.update", "COMMUNICATIONS", "Update announcements", "Edit in-app announcement content and targeting.", "PRIVILEGED"),
  permission("ANNOUNCEMENTS_ACTIVATE", "announcements.activate", "COMMUNICATIONS", "Activate announcements", "Activate or deactivate scheduled in-app announcements.", "PRIVILEGED"),
  permission("ANNOUNCEMENTS_DELETE", "announcements.delete", "COMMUNICATIONS", "Delete announcements", "Delete in-app announcements and their interaction state.", "CRITICAL"),
  permission("ANNOUNCEMENTS_PARTICIPANTS_VIEW", "announcements.participants.view", "COMMUNICATIONS", "View campaign participants", "View tracked announcement campaign participants and progress."),
  permission("ANNOUNCEMENTS_PARTICIPANTS_HISTORY_VIEW", "announcements.participants.history_view", "COMMUNICATIONS", "View campaign winner history", "View immutable tracked campaign winner history."),
  permission("ANNOUNCEMENTS_WINNER_MARK", "announcements.winner.mark", "COMMUNICATIONS", "Mark campaign winners", "Mark a qualified tracked campaign participant as a winner.", "PRIVILEGED"),
  permission("ANNOUNCEMENTS_WINNERS_VIEW", "announcements.winners.view", "COMMUNICATIONS", "View campaign winners", "View tracked campaign winner history."),
  permission("EMAIL_CAMPAIGN_CREATE", "email_campaign.create", "COMMUNICATIONS", "Create email campaigns", "Create and edit customer email drafts.", "PRIVILEGED"),
  permission("EMAIL_CAMPAIGN_SEND", "email_campaign.send", "COMMUNICATIONS", "Send email campaigns", "Send test email and confirmed customer email campaigns.", "CRITICAL"),
  permission("EMAIL_CAMPAIGN_HISTORY_VIEW", "email_campaign.history_view", "COMMUNICATIONS", "View email campaign history", "View customer email campaign status and safe delivery results."),
  permission("EMAIL_CAMPAIGN_MANAGE", "email_campaign.manage", "COMMUNICATIONS", "Manage email campaigns", "Delete drafts and cancel eligible campaigns.", "CRITICAL"),
  permission("AUDIT_VIEW", "audit.view", "AUDIT", "View audit logs", "View immutable Admin audit logs.", "PRIVILEGED"),
  permission("AUDIT_MANAGE", "audit.manage", "AUDIT", "Manage security-event investigations", "Acknowledge, resolve, or reopen security events.", "PRIVILEGED"),
  permission("AUDIT_EXPORT", "audit.export", "AUDIT", "Export audit logs", "Export permitted audit records.", "PRIVILEGED"),
  permission("REPORTS_VIEW", "reports.view", "REPORTS", "View reports", "View permitted operational reports."),
  permission("REPORTS_EXPORT", "reports.export", "REPORTS", "Export reports", "Export permitted operational reports.", "PRIVILEGED"),
  permission("SETTINGS_VIEW", "settings.view", "SETTINGS", "View settings", "View platform configuration."),
  permission("SETTINGS_UPDATE", "settings.update", "SETTINGS", "Update settings", "Update supported platform configuration.", "CRITICAL"),
  permission("FEATURE_CONTROL_VIEW", "feature_control.view", "FEATURE_CONTROL", "View Feature Control", "View customer feature configuration and history."),
  permission("FEATURE_CONTROL_MANAGE", "feature_control.manage", "FEATURE_CONTROL", "Manage Feature Control", "Enable, disable, show, hide, and schedule customer features.", "PRIVILEGED"),
  permission("FEATURE_CONTROL_PROTECTED_MANAGE", "feature_control.protected_manage", "FEATURE_CONTROL", "Manage protected features", "Change protected financial feature availability.", "CRITICAL"),
  permission("BRANCH_DASHBOARD_VIEW", "branch.dashboard.view", "BRANCHES", "View branch dashboard", "View the authenticated branch dashboard."),
  permission("BRANCH_TARGETS_VIEW", "branch.targets.view", "BRANCHES", "View branch targets", "View authenticated branch targets."),
  permission("BRANCH_REPORTS_VIEW", "branch.reports.view", "BRANCHES", "View branch reports", "View authenticated branch reports."),
  permission("BRANCH_STAFF_VIEW", "branch.staff.view", "BRANCHES", "View branch staff", "View staff in the authenticated branch."),
  permission("BRANCH_STAFF_MANAGE", "branch.staff.manage", "BRANCHES", "Manage branch staff", "Manage existing staff in the authenticated branch.", "PRIVILEGED"),
  permission("BRANCH_CUSTOMERS_VIEW", "branch.customers.view", "BRANCHES", "View branch customers", "View authenticated branch customers."),
  permission("BRANCH_CUSTOMERS_CREATE", "branch.customers.create", "BRANCHES", "Create branch customers", "Create customers for the authenticated branch.", "PRIVILEGED"),
  permission("BRANCH_KYC_MANAGE", "branch.kyc.manage", "BRANCHES", "Assign branch KYC", "Assign branch KYC workloads without approval authority.", "PRIVILEGED"),
  permission("BRANCH_DELIVERY_VIEW", "branch.delivery.view", "BRANCHES", "View branch delivery", "View branch delivery records."),
  permission("BRANCH_DELIVERY_MANAGE", "branch.delivery.manage", "BRANCHES", "Manage branch delivery", "Manage branch delivery records.", "PRIVILEGED"),
  permission("BRANCH_SOLAR_VIEW", "branch.solar.view", "BRANCHES", "View branch solar", "View branch solar records."),
  permission("BRANCH_SOLAR_MANAGE", "branch.solar.manage", "BRANCHES", "Manage branch solar", "Manage branch solar records.", "PRIVILEGED"),
  permission("BRANCH_MARKETPLACE_VIEW", "branch.marketplace.view", "BRANCHES", "View branch marketplace", "View branch marketplace records."),
  permission("BRANCH_MARKETPLACE_MANAGE", "branch.marketplace.manage", "BRANCHES", "Manage branch marketplace", "Manage branch marketplace records.", "PRIVILEGED"),
  permission("BRANCH_PHONE_VIEW", "branch.phone.view", "BRANCHES", "View branch phone financing", "View branch phone financing records."),
  permission("BRANCH_PHONE_MANAGE", "branch.phone.manage", "BRANCHES", "Manage branch phone financing", "Manage branch phone financing records.", "PRIVILEGED"),
  permission("BRANCH_EMPOWERMENT_VIEW", "branch.empowerment.view", "BRANCHES", "View branch empowerment", "View branch empowerment records."),
  permission("BRANCH_EMPOWERMENT_MANAGE", "branch.empowerment.manage", "BRANCHES", "Manage branch empowerment", "Manage branch empowerment records.", "PRIVILEGED"),
  permission("BRANCH_APPROVALS_VIEW", "branch.approvals.view", "BRANCHES", "View branch approvals", "View branch approval requests."),
  permission("BRANCH_APPROVALS_SUBMIT", "branch.approvals.submit", "BRANCHES", "Submit branch approvals", "Submit branch approval requests."),
  permission("BRANCH_FINANCE_VIEW", "branch.finance.view", "BRANCHES", "View branch finance", "View branch financial records."),
  permission("BRANCHES_VIEW", "branches.view", "BRANCHES", "View all branches", "View all ServicePay branches."),
  permission("BRANCHES_MANAGE", "branches.manage", "BRANCHES", "Manage all branches", "Create and configure ServicePay branches.", "PRIVILEGED"),
  permission("BRANCHES_TARGETS_MANAGE", "branches.targets.manage", "BRANCHES", "Manage branch targets", "Create or directly update branch targets.", "PRIVILEGED"),
  permission("BRANCHES_APPROVALS_VIEW", "branches.approvals.view", "BRANCHES", "View all branch approvals", "View all branch approval requests."),
  permission("BRANCHES_APPROVALS_MANAGE", "branches.approvals.manage", "BRANCHES", "Review branch approvals", "Review all branch approval requests.", "PRIVILEGED"),
  permission("BRANCHES_REPORTS_VIEW", "branches.reports.view", "BRANCHES", "View all branch reports", "View all branch reports."),
  permission("BRANCHES_STAFF_MANAGE", "branches.staff.manage", "BRANCHES", "Manage branch managers", "Create, reassign, secure, and remove branch manager accounts.", "CRITICAL"),
]);

const STAFF_PERMISSIONS = Object.freeze(Object.fromEntries(
  STAFF_PERMISSION_CATALOG.map((item) => [item.key, item.value])
));
const STAFF_PERMISSION_VALUES = Object.freeze(
  STAFF_PERMISSION_CATALOG.map((item) => item.value)
);
const permissionByKey = new Map(
  STAFF_PERMISSION_CATALOG.map((item) => [item.key, item.value])
);
const permissionByValue = new Set(STAFF_PERMISSION_VALUES);

const STAFF_PERMISSION_ALIASES = Object.freeze({
  "announcement.view": STAFF_PERMISSIONS.ANNOUNCEMENTS_VIEW,
  "announcement.summary": STAFF_PERMISSIONS.ANNOUNCEMENTS_SUMMARY,
  "announcement.create": STAFF_PERMISSIONS.ANNOUNCEMENTS_CREATE,
  "announcement.update": STAFF_PERMISSIONS.ANNOUNCEMENTS_UPDATE,
  "announcement.activate": STAFF_PERMISSIONS.ANNOUNCEMENTS_ACTIVATE,
  "announcement.delete": STAFF_PERMISSIONS.ANNOUNCEMENTS_DELETE,
  "announcement.participants.view": STAFF_PERMISSIONS.ANNOUNCEMENTS_PARTICIPANTS_VIEW,
  "announcement.participants.history_view": STAFF_PERMISSIONS.ANNOUNCEMENTS_PARTICIPANTS_HISTORY_VIEW,
  "announcement.winner.mark": STAFF_PERMISSIONS.ANNOUNCEMENTS_WINNER_MARK,
  "announcement.winners.view": STAFF_PERMISSIONS.ANNOUNCEMENTS_WINNERS_VIEW,
  "role.view": STAFF_PERMISSIONS.ROLES_VIEW,
  "role.create": STAFF_PERMISSIONS.ROLES_CREATE,
  "role.update": STAFF_PERMISSIONS.ROLES_UPDATE,
  "roles.assign": STAFF_PERMISSIONS.ROLES_ASSIGN_PERMISSIONS,
  "wallet.view": STAFF_PERMISSIONS.WALLETS_VIEW,
  "wallet.fund": STAFF_PERMISSIONS.WALLETS_FUND,
  "wallet.adjust": STAFF_PERMISSIONS.WALLETS_ADJUST,
  "business_partner.view": STAFF_PERMISSIONS.BUSINESS_PARTNERS_VIEW,
  "business_partner.manage": STAFF_PERMISSIONS.BUSINESS_PARTNERS_UPDATE,
  "phone-financing.view": STAFF_PERMISSIONS.PHONE_FINANCING_VIEW,
  "phone-financing.manage": STAFF_PERMISSIONS.PHONE_FINANCING_MANAGE,
  "settings.edit": STAFF_PERMISSIONS.SETTINGS_UPDATE,
  "communications.email.create": STAFF_PERMISSIONS.EMAIL_CAMPAIGN_CREATE,
  "communications.email.send": STAFF_PERMISSIONS.EMAIL_CAMPAIGN_SEND,
  "communications.email.history": STAFF_PERMISSIONS.EMAIL_CAMPAIGN_HISTORY_VIEW,
  "communications.email.manage": STAFF_PERMISSIONS.EMAIL_CAMPAIGN_MANAGE,
});

const normalizeStaffPermission = (value) => {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (permissionByValue.has(raw)) return raw;
  const lower = raw.toLowerCase();
  if (permissionByValue.has(lower)) return lower;
  if (STAFF_PERMISSION_ALIASES[lower]) return STAFF_PERMISSION_ALIASES[lower];
  const key = raw.toUpperCase().replace(/[\s.-]+/g, "_");
  return permissionByKey.get(key) || null;
};

const validateStaffPermissions = (
  permissions,
  { allowWildcard = false, allowEmpty = true } = {}
) => {
  if (!Array.isArray(permissions)) {
    return { valid: false, permissions: [], invalidPermissions: [], message: "Permissions must be provided as a list." };
  }
  const normalized = [];
  const invalidPermissions = [];
  for (const item of permissions) {
    const raw = String(item || "").trim();
    if (allowWildcard && raw === "*") {
      normalized.push("*");
      continue;
    }
    const value = normalizeStaffPermission(raw);
    if (!value) invalidPermissions.push(raw);
    else normalized.push(value);
  }
  const invalid = [...new Set(invalidPermissions)];
  const valid = [...new Set(normalized)];
  if (invalid.length) {
    return { valid: false, permissions: valid, invalidPermissions: invalid, message: `Unknown permissions: ${invalid.join(", ")}.` };
  }
  if (!allowEmpty && valid.length === 0) {
    return { valid: false, permissions: [], invalidPermissions: [], message: "At least one permission is required." };
  }
  return { valid: true, permissions: valid, invalidPermissions: [], message: "" };
};

const ROLE_ALIASES = Object.freeze({
  ADMIN: "HEAD_OFFICE",
  SUPER_ADMIN: "HEAD_OFFICE",
  SERVICEPAY_SUPER_ADMIN: "HEAD_OFFICE",
  HEAD_OFFICE_ADMIN: "HEAD_OFFICE",
  SUPPORT_AGENT: "SUPPORT_STAFF",
  CUSTOMER_SUPPORT: "SUPPORT_STAFF",
  RIDER: "DELIVERY_RIDER",
  PHONE_OFFICER: "PHONE_FINANCING_OFFICER",
});
const normalizeRoleName = (value) => String(value || "")
  .trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const canonicalRoleName = (value) => {
  const normalized = normalizeRoleName(value);
  return ROLE_ALIASES[normalized] || normalized;
};
const FULL_ACCESS_ROLE_NAMES = Object.freeze([
  "HEAD_OFFICE", "ADMIN", "SUPER_ADMIN", "SERVICEPAY_SUPER_ADMIN",
  "HEAD_OFFICE_ADMIN",
]);
const ROLE_HIERARCHY = Object.freeze({
  HEAD_OF_MARKETING: 60,
  MARKETING_OFFICER: 20,
  HEAD_OFFICE: 100,
  SVP: 90,
  SUB_ADMIN: 80,
  INTERNAL_AUDITOR: 70,
  FINANCE_MANAGER: 65,
  OPERATIONS_MANAGER: 60,
  COMPLIANCE_MANAGER: 60,
  DELIVERY_MANAGER: 60,
  SUPPORT_MANAGER: 55,
  ZONAL_MANAGER: 50,
  STATE_MANAGER: 40,
  ACCOUNTANT: 35,
  KYC_OFFICER: 30,
  SUPPORT_STAFF: 25,
  SOLAR_OFFICER: 20,
  PHONE_FINANCING_OFFICER: 20,
  DELIVERY_RIDER: 10,
  AGENT: 10,
  BUSINESS_PARTNER: 10,
  BRANCH_MANAGER: 20,
  CUSTOMER: 0,
});
const scopeForRole = (role, user = {}) => {
  const canonical = canonicalRoleName(role);
  if (canonical === "HEAD_OFFICE") return Object.freeze({ type: "GLOBAL" });
  if (canonical === "ZONAL_MANAGER") return Object.freeze({ type: "ZONE", zone: user.zone || null });
  if (canonical === "STATE_MANAGER") {
    return Object.freeze({ type: "STATE", zone: user.zone || null, state: user.state || null });
  }
  if (canonical === "BUSINESS_PARTNER") {
    return Object.freeze({
      type: "BUSINESS_PARTNER",
      businessPartnerId: user.businessPartnerProfile || user.businessPartnerId || null,
    });
  }
  if (canonical === "BRANCH_MANAGER") {
    return Object.freeze({ type: "BRANCH", branchId: user.branchId || null });
  }
  if (canonical === "DELIVERY_MANAGER") {
    const territory = user.deliveryTerritory || {};
    return Object.freeze({
      type: "DELIVERY_TERRITORY",
      officeId: user.deliveryOfficeId ? String(user.deliveryOfficeId) : null,
      branchId: user.branchId || null,
      branchIds: Array.isArray(territory.branchIds) ? territory.branchIds.map(String) : [],
      states: Array.isArray(territory.states)
        ? territory.states.map((s) => String(s || "").trim().toUpperCase()).filter(Boolean)
        : (user.state ? [String(user.state).trim().toUpperCase()] : []),
      lgas: Array.isArray(territory.lgas)
        ? territory.lgas.map((l) => String(l || "").trim()).filter(Boolean)
        : (user.lga ? [String(user.lga).trim()] : []),
      allowInterstate: territory.allowInterstate !== false,
      canManagePricing: territory.canManagePricing === true,
    });
  }
  return Object.freeze({ type: "SELF", userId: user._id || user.id || null });
};
const directRolePermissions = Object.freeze({
  SVP: Object.freeze([]),
  BRANCH_MANAGER: Object.freeze([
    STAFF_PERMISSIONS.BRANCH_DASHBOARD_VIEW,
    STAFF_PERMISSIONS.BRANCH_TARGETS_VIEW,
    STAFF_PERMISSIONS.BRANCH_REPORTS_VIEW,
    STAFF_PERMISSIONS.BRANCH_STAFF_VIEW,
    STAFF_PERMISSIONS.BRANCH_STAFF_MANAGE,
    STAFF_PERMISSIONS.BRANCH_CUSTOMERS_VIEW,
    STAFF_PERMISSIONS.BRANCH_CUSTOMERS_CREATE,
    STAFF_PERMISSIONS.BRANCH_KYC_MANAGE,
    STAFF_PERMISSIONS.BRANCH_DELIVERY_VIEW,
    STAFF_PERMISSIONS.BRANCH_DELIVERY_MANAGE,
    STAFF_PERMISSIONS.BRANCH_SOLAR_VIEW,
    STAFF_PERMISSIONS.BRANCH_SOLAR_MANAGE,
    STAFF_PERMISSIONS.BRANCH_MARKETPLACE_VIEW,
    STAFF_PERMISSIONS.BRANCH_MARKETPLACE_MANAGE,
    STAFF_PERMISSIONS.BRANCH_PHONE_VIEW,
    STAFF_PERMISSIONS.BRANCH_PHONE_MANAGE,
    STAFF_PERMISSIONS.BRANCH_EMPOWERMENT_VIEW,
    STAFF_PERMISSIONS.BRANCH_EMPOWERMENT_MANAGE,
    STAFF_PERMISSIONS.BRANCH_APPROVALS_VIEW,
    STAFF_PERMISSIONS.BRANCH_APPROVALS_SUBMIT,
    STAFF_PERMISSIONS.BRANCH_FINANCE_VIEW,
  ]),
  ZONAL_MANAGER: Object.freeze([
    STAFF_PERMISSIONS.DASHBOARD_VIEW, STAFF_PERMISSIONS.USERS_CREATE,
    STAFF_PERMISSIONS.USERS_VIEW, STAFF_PERMISSIONS.USERS_UPDATE,
    STAFF_PERMISSIONS.USERS_SUSPEND, STAFF_PERMISSIONS.TRANSACTIONS_VIEW,
    STAFF_PERMISSIONS.REPORTS_VIEW,
  ]),
  STATE_MANAGER: Object.freeze([
    STAFF_PERMISSIONS.DASHBOARD_VIEW, STAFF_PERMISSIONS.USERS_CREATE,
    STAFF_PERMISSIONS.USERS_VIEW, STAFF_PERMISSIONS.USERS_UPDATE,
    STAFF_PERMISSIONS.USERS_SUSPEND, STAFF_PERMISSIONS.TRANSACTIONS_VIEW,
    STAFF_PERMISSIONS.REPORTS_VIEW,
  ]),
  DELIVERY_MANAGER: Object.freeze([
    STAFF_PERMISSIONS.DELIVERY_VIEW,
    STAFF_PERMISSIONS.DELIVERY_ASSIGN,
    STAFF_PERMISSIONS.DELIVERY_UPDATE,
    STAFF_PERMISSIONS.DELIVERY_CANCEL,
    STAFF_PERMISSIONS.RIDERS_VIEW,
    STAFF_PERMISSIONS.RIDERS_MANAGE,
    STAFF_PERMISSIONS.DELIVERY_CENTER_VIEW,
    STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_CREATE,
    STAFF_PERMISSIONS.DELIVERY_CENTER_ORDERS_MANAGE,
    STAFF_PERMISSIONS.DELIVERY_CENTER_PAYMENTS_CONFIRM,
    STAFF_PERMISSIONS.DELIVERY_CENTER_RIDERS_MANAGE,
    STAFF_PERMISSIONS.DELIVERY_CENTER_FINANCE_VIEW,
    STAFF_PERMISSIONS.DELIVERY_CENTER_EXPENSES_MANAGE,
    STAFF_PERMISSIONS.DELIVERY_CENTER_REPORTS_EXPORT,
    STAFF_PERMISSIONS.DELIVERY_CENTER_SUPPORT_MANAGE,
  ]),
});

const effectivePermissionsForUser = (user = {}) => {
  const rawRole = normalizeRoleName(user.role);
  if (FULL_ACCESS_ROLE_NAMES.includes(rawRole)) return ["*"];
  const canonical = canonicalRoleName(rawRole);
  if (canonical === "STAFF" && user.isStaff === true) {
    const role = user.staffRoleId;
    if (!role || typeof role !== "object" || role.status !== "ACTIVE") return [];
    return validateStaffPermissions(role.permissions || []).permissions;
  }
  if (canonical === "SVP") return validateStaffPermissions(user.svpPermissions || []).permissions;
  if (canonical === "BRANCH_MANAGER") {
    const requested = Array.isArray(user.branchManagerPermissions)
      ? validateStaffPermissions(user.branchManagerPermissions).permissions
      : directRolePermissions.BRANCH_MANAGER;
    return requested.filter((permission) => directRolePermissions.BRANCH_MANAGER.includes(permission));
  }
  if (canonical === "ZONAL_MANAGER" && user.managementAccess === "READ_ONLY") {
    return directRolePermissions.ZONAL_MANAGER.filter(permission => permission.endsWith(".view"));
  }
  return [...(directRolePermissions[canonical] || [])];
};

module.exports = {
  STAFF_PERMISSIONS,
  STAFF_PERMISSION_VALUES,
  STAFF_PERMISSION_CATALOG,
  STAFF_PERMISSION_ALIASES,
  ROLE_ALIASES,
  ROLE_HIERARCHY,
  FULL_ACCESS_ROLE_NAMES,
  directRolePermissions,
  normalizeRoleName,
  canonicalRoleName,
  canonicalPermission: normalizeStaffPermission,
  normalizeStaffPermission,
  validateStaffPermissions,
  scopeForRole,
  effectivePermissionsForUser,
};