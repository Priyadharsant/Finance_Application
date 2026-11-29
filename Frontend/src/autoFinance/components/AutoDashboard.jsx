import React, { useState } from "react";
import {
  AlertTriangle,
  CalendarDays,
  CarFront,
  CheckCircle2,
  Clock3,
  Plus,
  Zap,
  Download,
  Calendar,
  X,
  RotateCcw,
  FileSpreadsheet,
  Search,
} from "lucide-react";
import PhoneLink from "../common/PhoneLink";
import MetricTooltipCard from "../../components/MetricTooltipCard.jsx";
import { money, dateLabel } from "../services/autoFinanceApi";
import { exportAutoCategoryReport } from "../../globalCapital/services/globalCapitalExportUtils";
import { globalCapitalApi } from "../../globalCapital/services/globalCapitalApi";

export default function AutoDashboard({
  overview = {},
  dashboardLoans = [],
  loanSerialById = new Map(),
  dashboardData = {},
  statusFilter,
  setStatusFilter,
  dashboardMonthFilter = "",
  setDashboardMonthFilter,
  search = "",
  setSearch,
  handleExportDashboardLoans,
  sortConfig,
  handleSort,
  setShowCreateLoan,
  openLoanDetails,
  setPayEmiModal,
  setPayForm,
}) {
  const [downloadingAutoReport, setDownloadingAutoReport] = useState(false);

  const handleExportAutoReport = async () => {
    try {
      setDownloadingAutoReport(true);
      const reportData = await globalCapitalApi.getMasterBusinessLedger();
      exportAutoCategoryReport(reportData, {
        loans: dashboardLoans,
        overview,
        dashboardMetrics: {
          totalCapital: Number(overview.total_capital || 0),
          kaiIruppu: Number(overview.kai_iruppu || 0),
          expenses: Number(overview.expenses || 0),
          totalFinanceGross: Number(isDashboardFiltered ? dashExpectedReturn : (overview.total_expected ?? dashExpectedReturn)),
          interest: Number(overview.total_profit || Math.max(0, dashExpectedReturn - dashDisbursed)),
          amountGiven: Number(isDashboardFiltered ? dashDisbursed : (overview.total_disbursed ?? dashDisbursed)),
          collectionAmount: Number(displayCashCollected || 0),
          fineCollected: Number(displayFineCollected || 0),
          remaining: Number(displayRemaining || 0),
        },
      });
    } catch (e) {
      console.error(e);
      alert("Failed to export Auto Finance Report: " + e.message);
    } finally {
      setDownloadingAutoReport(false);
    }
  };

  const isDashboardFiltered = statusFilter !== "ALL" || Boolean(dashboardMonthFilter) || Boolean(search);

  const dashDisbursed = dashboardLoans.reduce((sum, l) => sum + Number(l.loan_amount || 0), 0);
  const dashLoanRepayments = dashboardLoans.reduce((sum, l) => sum + Number(l.total_paid || 0), 0);
  const dashFineCollected = dashboardLoans.reduce((sum, l) => sum + Number(l.total_fine_paid || 0), 0);
  const dashCollected = dashLoanRepayments + dashFineCollected;
  const dashExpectedReturn = dashboardLoans.reduce(
    (sum, loan) => sum + Number(
      loan.agreed_total_payable ?? loan.total_payable ??
      (Number(loan.loan_amount || 0) + Number(loan.total_interest || 0)),
    ),
    0,
  );
  const dashRemaining = Math.max(0, dashExpectedReturn - dashLoanRepayments);
  const displayRemaining = isDashboardFiltered
    ? dashRemaining
    : Number(overview.remaining ?? dashRemaining);
  const displayFineCollected = isDashboardFiltered
    ? dashFineCollected
    : Number(overview.total_fine_collected ?? dashFineCollected);
  // Collection Amount without fines
  const displayCashCollected = isDashboardFiltered
    ? dashLoanRepayments
    : Number(overview.total_loan_repayments ?? dashLoanRepayments);
  const dashOverdueCount = dashboardLoans.filter((l) => {
    const todayStr = new Date().toISOString().slice(0, 10);
    return l.next_due_date && new Date(l.next_due_date) < new Date(todayStr);
  }).length;
  const dashDueTodayCount = dashboardLoans.filter((l) => {
    const todayStr = new Date().toISOString().slice(0, 10);
    const dueStr = l.next_due_date ? new Date(l.next_due_date).toISOString().slice(0, 10) : "";
    return dueStr === todayStr;
  }).length;
  const dashRecoveryRate = dashExpectedReturn > 0
    ? Math.round((dashLoanRepayments / dashExpectedReturn) * 100)
    : (dashDisbursed > 0 ? Math.round((dashLoanRepayments / dashDisbursed) * 100) : 0);
  const dashProjectedAmount = dashCollected + dashboardLoans
    .filter((loan) => loan.status === "ACTIVE")
    .reduce((sum, loan) => sum + Number(
      loan.monthly_installment || loan.emi_amount || (Number(loan.loan_amount || 0) * 0.1),
    ), 0);

  return (
    <section className="content autoModulePage autoDashboardPage">
      <div className="intro autoModuleHero">
        <div>
          <span className="overline autoBadgeTag">
            AUTO FINANCE ANALYTICS
          </span>
          <h2>Vehicle Loans &amp; Business Analytics</h2>
          <p>
            Real-time loan position, loans given, EMI collections, and vehicle details.
          </p>
        </div>
        <div className="actionGroup autoModuleHeroActions">
          <button
            type="button"
            className="unifiedReportBtn"
            onClick={handleExportAutoReport}
            disabled={downloadingAutoReport}
            title="Download complete Auto Finance Report (.xlsx)"
          >
            <FileSpreadsheet size={16} />
            <span>{downloadingAutoReport ? "Compiling..." : "Download Report (.xlsx)"}</span>
          </button>
        </div>
      </div>

      {/* SECTION 1: Capital, Cash & Accounts */}
      <div className="metricGroupHeading">
        <h3>Capital, Cash &amp; Accounts</h3>
        <p>Total capital, liquid cash in hand (Kai Iruppu), expenses, and customer count for Auto Finance.</p>
      </div>
      <div className="metricGrid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))" }}>
        <MetricTooltipCard
          title="Total customers"
          value={overview.total_customers || dashboardLoans.length}
          tone="autoMetric blue"
          detail="Active & vehicle loan accounts"
          definition="Number of vehicle loan customer accounts in Auto Finance."
          formula="Count of autofinance_customers."
          period="Lifetime to date."
          source="autofinance_customers."
        />
        <MetricTooltipCard
          title="Total Capital"
          value={money(overview.total_capital || 0)}
          tone="autoMetric blue"
          detail="Auto Finance allocated capital"
          definition="Total capital contributions allocated to Auto Finance."
          formula="Sum of partner_capital_transactions where target_module = 'AUTO'."
          period="Lifetime to date."
          source="partner_capital_transactions."
        />
        <MetricTooltipCard
          title="Kai Iruppu (Cash in Hand)"
          value={money(overview.kai_iruppu || 0)}
          tone="autoMetric green"
          detail="Liquid auto cash (incl. fines)"
          definition="Liquid cash available for Auto Finance operations."
          formula="Auto Capital + EMI Collections + Fine Collected - Disbursements - Auto Expenses."
          period="Current available cash position."
          source="Partner capital, payments, loans, and expenses."
        />
        <MetricTooltipCard
          title="Expense on Auto Finance"
          value={money(overview.expenses || 0)}
          tone="autoMetric orange"
          detail="Operational & brokerage expenses"
          definition="Total operational expenses incurred in Auto Finance."
          formula="Sum of expenses where category = 'AUTO'."
          period="Lifetime to date."
          source="expenses."
        />
      </div>

      {/* SECTION 2: Loan Portfolio & Collections */}
      <div className="metricGroupHeading">
        <h3>Loan Portfolio &amp; Collections</h3>
        <p>Principal issued, scheduled interest, disbursed amount, and EMI collections.</p>
      </div>
      <div className="metricGrid" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))" }}>
        <MetricTooltipCard
          title="Total Finance Given (Gross)"
          value={money(isDashboardFiltered ? dashExpectedReturn : (overview.total_expected ?? dashExpectedReturn))}
          tone="autoMetric"
          detail="Contractual total payable"
          definition="Total gross amount payable on auto vehicle loans (Principal + Interest)."
          formula="Sum of agreed_total_payable or principal + scheduled interest."
          period="All non-cancelled vehicle loans."
          source="autofinance_loans and emi schedules."
        />
        <MetricTooltipCard
          title="Interest"
          value={money(overview.total_profit || Math.max(0, dashExpectedReturn - dashDisbursed))}
          tone="autoMetric"
          detail="Scheduled auto loan profit"
          definition="Total finance interest and charges scheduled on vehicle loans."
          formula="Sum of interest_component from EMI schedules."
          period="Lifetime to date."
          source="autofinance_emi_schedules."
        />
        <MetricTooltipCard
          title="Amount Given"
          value={money(isDashboardFiltered ? dashDisbursed : (overview.total_disbursed ?? dashDisbursed))}
          tone="autoMetric"
          detail="Net vehicle loan principal"
          definition="Net principal amount disbursed for vehicle purchases or refinance."
          formula="Sum of loan_amount."
          period="All non-cancelled vehicle loans."
          source="autofinance_loans."
        />
        <MetricTooltipCard
          title="Collection Amount"
          value={money(displayCashCollected)}
          tone="autoMetric green"
          detail={`${isDashboardFiltered ? dashRecoveryRate : (overview.recovery_rate ?? dashRecoveryRate)}% EMI recovery`}
          definition="Total cash received from loan and EMI repayments on auto loans (excluding fines)."
          formula="Sum of loan EMI and principal/interest payments received."
          period="Lifetime to date."
          source="autofinance_payments."
        />
        <MetricTooltipCard
          title="Fine Collected"
          value={money(displayFineCollected)}
          tone="autoMetric teal"
          detail="Auto Finance fines received"
          definition="Fine amounts recorded with Auto Finance collections."
          formula="Sum of fine_amount from Auto Finance payments."
          period="Lifetime to date."
          source="autofinance_payments."
        />
        <MetricTooltipCard
          title="Remaining"
          value={money(displayRemaining)}
          tone="autoMetric orange"
          detail="Principal & EMI dues pending"
          definition="Outstanding loan balance still receivable from vehicle borrowers."
          formula="Total Expected Return minus Total Collected."
          period="All active vehicle loans."
          source="autofinance_loans and autofinance_payments."
        />
      </div>

      {/* COMPREHENSIVE VEHICLE LOANS PORTFOLIO TABLE */}
      <div className="card tableWrap" style={{ marginBottom: "28px" }}>
        <div
          className="cardHead"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div>
            <span className="overline" style={{ color: "#059669" }}>
              ACTIVE VEHICLE LOANS &amp; DUE TRACKING
            </span>
            <h3 style={{ marginTop: "2px" }}>
              <Zap size={17} /> Active Vehicle Loans &amp; Due Tracking
            </h3>
            <p>
              Active ongoing vehicle loans, payment progress, and actionable dues.
            </p>
          </div>
          <div
            style={{
              display: "flex",
              gap: "8px",
              flexWrap: "wrap",
              alignItems: "center",
            }}
          >
            <select
              className="autoSelect"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                marginRight: "4px",
              }}
            >
              <option value="ALL">All Active Loans</option>
              <option value="OVERDUE">Overdue Dues</option>
              <option value="DUE_TODAY">Due Today</option>
              <option value="UPCOMING">Upcoming Dues</option>
            </select>

            {/* Month Calendar Picker */}
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                background: "#ffffff",
                padding: "4px 8px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
              }}
              title="Filter dues by month calendar"
            >
              <Calendar size={14} color="#0f766e" />
              <input
                type="month"
                value={dashboardMonthFilter}
                onChange={(e) => setDashboardMonthFilter?.(e.target.value)}
                style={{
                  border: "none",
                  outline: "none",
                  fontSize: "12px",
                  color: "#1e293b",
                  fontWeight: "500",
                  background: "transparent",
                  cursor: "pointer",
                }}
                title="Filter dues by month"
              />
              {dashboardMonthFilter && (
                <button
                  type="button"
                  onClick={() => setDashboardMonthFilter?.("")}
                  style={{
                    border: "none",
                    background: "transparent",
                    color: "#94a3b8",
                    cursor: "pointer",
                    padding: "0 2px",
                  }}
                  title="Clear Month Filter"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            {/* Universal Search Input */}
            {setSearch && (
              <div
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  background: "#ffffff",
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                }}
              >
                <Search size={14} color="#64748b" />
                <input
                  type="text"
                  placeholder="Search customer, phone, reg no, make..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  style={{
                    border: "none",
                    outline: "none",
                    fontSize: "12px",
                    color: "#1e293b",
                    width: "160px",
                    background: "transparent",
                  }}
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    style={{
                      border: "none",
                      background: "transparent",
                      color: "#94a3b8",
                      cursor: "pointer",
                      padding: "0 2px",
                    }}
                    title="Clear Search"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
        <table className="autoDashboardLoansTable">
          <thead>
            <tr>
              <th style={{ width: "50px" }}>S.No</th>
              <th
                className="clickable"
                onClick={() => handleSort("first_name")}
              >
                Customer{" "}
                {sortConfig.key === "first_name" &&
                  (sortConfig.direction === "asc" ? "↑" : "↓")}
              </th>
              <th
                className="clickable"
                onClick={() => handleSort("registration_number")}
              >
                Vehicle & Reg No{" "}
                {sortConfig.key === "registration_number" &&
                  (sortConfig.direction === "asc" ? "↑" : "↓")}
              </th>
              <th
                className="clickable"
                onClick={() => handleSort("amount")}
              >
                Loan Details{" "}
                {sortConfig.key === "amount" &&
                  (sortConfig.direction === "asc" ? "↑" : "↓")}
              </th>
              <th
                className="clickable"
                onClick={() => handleSort("total_paid")}
              >
                Payment Progress{" "}
                {sortConfig.key === "total_paid" &&
                  (sortConfig.direction === "asc" ? "↑" : "↓")}
              </th>
              <th
                className="clickable"
                onClick={() => handleSort("due_date")}
              >
                Due Status{" "}
                {sortConfig.key === "due_date" &&
                  (sortConfig.direction === "asc" ? "↑" : "↓")}
              </th>
              <th>EMI</th>
            </tr>
          </thead>
          <tbody>
            {dashboardLoans.map((l) => {
              const getLocalDateString = (d) => {
                if (!d) return "";
                const dt = new Date(d);
                if (isNaN(dt.getTime())) return "";
                const y = dt.getFullYear();
                const m = String(dt.getMonth() + 1).padStart(2, "0");
                const day = String(dt.getDate()).padStart(2, "0");
                return `${y}-${m}-${day}`;
              };

              const todayStr = getLocalDateString(new Date());
              const dueStr = getLocalDateString(l.next_due_date);
              const isToday = Boolean(dueStr && dueStr === todayStr);
              const isOverdue = Boolean(dueStr && dueStr < todayStr);
              const hasUpcoming = Boolean(dueStr && dueStr > todayStr);

              // Monthly due amount calculation
              const dashDue = (dashboardData.dueSchedules || []).find(
                (d) => String(d.loan_id) === String(l.id),
              );
              const monthlyDueAmount = dashDue
                ? (dashDue.remaining_emi_amount !== undefined ? Number(dashDue.remaining_emi_amount) : Math.max(0, Number(dashDue.total_emi || 0) - Number(dashDue.collected_amount || 0)))
                : Number(l.next_emi_amount || 0);
              const instNo = dashDue
                ? dashDue.installment_number
                : l.next_installment_number || "?";
              const emiId = dashDue ? dashDue.id : l.next_emi_id;

              const overdueMonths = Number(
                l.overdue_dues_count || l.overdue_due_count || (isOverdue ? Math.max(1, Number(l.pending_dues_count || 1)) : 0)
              );

              // Determine partial or pending status of the due installment
              const dueStatus = dashDue?.status || l.next_emi_status || "";
              const paidSoFar = Number(dashDue?.collected_amount || l.next_emi_collected || 0);
              const fullInstallmentEmi = Number(dashDue?.total_emi || l.next_emi_total || (monthlyDueAmount + paidSoFar));
              const carriedAmount = Number(dashDue?.pending_amount || l.next_emi_pending_amount || 0);
              const currentMonthDueAmount = Math.max(0, monthlyDueAmount - carriedAmount);
              const remainingInterest = Number(dashDue?.remaining_interest ?? Math.max(0, Number(dashDue?.interest_component ?? l.next_emi_interest ?? 0) - Number(dashDue?.paid_interest ?? l.next_emi_paid_interest ?? 0)));
              const remainingPrincipal = Number(dashDue?.remaining_principal ?? Math.max(0, Number(dashDue?.principal_component ?? l.next_emi_principal ?? 0) - Number(dashDue?.paid_principal ?? l.next_emi_paid_principal ?? 0)));

              const isPartial = dueStatus === "PARTIAL" || (paidSoFar > 0 && monthlyDueAmount > 0);
              // Only consider pending if due date is strictly in the past (< current date)
              const isPending = !isPartial && isOverdue;

              return (
                <tr
                  key={l.id}
                  className="clickable"
                  onClick={() => openLoanDetails(l.id)}
                >
                  <td style={{ color: "#64748b", fontWeight: "600", width: "50px" }}>{loanSerialById.get(String(l.id)) || "—"}</td>
                  <td>
                    <div className="customerNameCell">
                      <div>
                        <b>
                          {l.first_name} {l.last_name}
                        </b>
                        <small>
                          {l.phone ? (
                            <PhoneLink phone={l.phone} icon />
                          ) : (
                            l.customer_code
                          )}
                        </small>
                      </div>
                    </div>
                  </td>
                  <td>
                    <b>
                      {l.make || "Vehicle"} {l.model}
                    </b>
                    <small
                      className="autoRegNo"
                      style={{ display: "inline-block", marginTop: "3px" }}
                    >
                      {l.registration_number || l.vehicle_type}
                    </small>
                  </td>
                  <td>
                    <b>{money(l.loan_amount)}</b>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px", marginTop: "3px" }}>
                      <small style={{ display: "block", color: "#64748b", lineHeight: 1.35 }}>
                        {l.interest_rate}% ({l.interest_type || "FLAT"}) • {l.tenure_months} Mo
                      </small>
                      <small style={{ display: "block", color: "#64748b", lineHeight: 1.35 }}>
                        Interest amount: {money(l.total_interest)}
                      </small>
                    </div>
                  </td>
                  <td>
                    <b className="greenText">{money(Number(l.total_paid || 0))}</b>
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: "7px", rowGap: "1px", marginTop: "2px", fontSize: "10.5px", lineHeight: 1.2 }}>
                      {Number(l.total_fine_paid || 0) > 0 && <span style={{ color: "#a16207", fontWeight: 650 }}>Fine: {money(l.total_fine_paid)}</span>}
                      <span style={{ color: "#64748b" }}>Last: {l.last_collected_date ? dateLabel(l.last_collected_date) : "—"}</span>
                    </div>
                    <small style={{ display: "block", marginTop: "1px", lineHeight: 1.15 }}>
                      <span
                        style={{
                          color:
                            isPartial
                              ? "#d97706"
                              : Number(l.pending_dues_count || 0) > 0
                              ? "#c2410c"
                              : "#047857",
                          fontWeight: isPartial ? 700 : "normal",
                        }}
                      >
                        <Clock3
                          size={11}
                          style={{ verticalAlign: "middle" }}
                        />{" "}
                        {isPartial ? "Partial Due" : `${l.pending_dues_count || 0} Pending`}
                      </span>
                    </small>
                  </td>
                  <td>
                    {isToday || isOverdue || hasUpcoming ? (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "flex-start",
                          gap: "4px",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                          {isPartial ? (
                            <span
                              className="tag"
                              style={{
                                background: "#fef3c7",
                                color: "#b45309",
                                border: "1px solid #fde68a",
                                fontSize: "10px",
                                padding: "2px 6px",
                                fontWeight: "800",
                              }}
                            >
                              PARTIAL
                            </span>
                          ) : isPending ? (
                            <span
                              className="tag"
                              style={{
                                background: isOverdue ? "#fee2e2" : isToday ? "#ffedd5" : "#eff6ff",
                                color: isOverdue ? "#b91c1c" : isToday ? "#c2410c" : "#1d4ed8",
                                border: `1px solid ${isOverdue ? "#fecaca" : isToday ? "#fed7aa" : "#dbeafe"}`,
                                fontSize: "10px",
                                padding: "2px 6px",
                                fontWeight: "800",
                              }}
                            >
                              PENDING
                            </span>
                          ) : null}

                          <span
                            className="tag"
                            style={{
                              background: isToday ? "#fff7ed" : isOverdue ? "#fef2f2" : "#eff6ff",
                              color: isToday ? "#c2410c" : isOverdue ? "#b91c1c" : "#1d4ed8",
                              border: `1px solid ${isToday ? "#ffedd5" : isOverdue ? "#fecaca" : "#dbeafe"}`,
                              fontSize: "10px",
                              padding: "2px 6px",
                              fontWeight: isOverdue ? "700" : "500",
                            }}
                          >
                            {isToday ? "DUE TODAY" : isOverdue ? (overdueMonths > 1 ? `${overdueMonths} MONTHS OVERDUE` : "1 MONTH OVERDUE") : "UPCOMING"}
                          </span>
                        </div>

                        <b
                          style={{
                            color: isPartial ? "#d97706" : isOverdue ? "#dc2626" : isToday ? "#d97706" : "#1e3a8a",
                            fontSize: "13px",
                          }}
                        >
                          {money(monthlyDueAmount)}
                        </b>
                        <small
                          style={{ color: "#64748b", fontSize: "11px" }}
                        >
                          Inst #{instNo} {isPartial && paidSoFar > 0 ? `· Paid: ${money(paidSoFar)}` : hasUpcoming ? `· Due: ${dateLabel(l.next_due_date)}` : ""}
                        </small>
                        {carriedAmount > 0 && (
                          <small style={{ color: "#92400e", fontSize: "11px" }}>
                            Previous month pending: {money(carriedAmount)}
                          </small>
                        )}
                        {Number(dashDue?.pending_amount_forwarded || 0) > 0 && (
                          <small style={{ color: "#b45309", fontSize: "11px", fontWeight: 700 }}>
                            Pending amount: {money(dashDue.pending_amount_forwarded)}
                          </small>
                        )}
                      </div>
                    ) : (
                      <span
                        className="tag"
                        style={{
                          background: "#ecfdf5",
                          color: "#047857",
                          border: "1px solid #d1fae5",
                        }}
                      >
                        <CheckCircle2
                          size={13}
                          style={{
                            verticalAlign: "middle",
                            marginRight: "2px",
                          }}
                        />{" "}
                        UP TO DATE
                      </span>
                    )}
                  </td>
                  <td>
                    {(isToday || isOverdue || hasUpcoming) && emiId ? (
                      <button
                        className="payButton"
                        style={{
                          background: isPartial
                            ? "#d97706"
                            : isOverdue
                            ? "#dc2626"
                            : hasUpcoming
                            ? "#2563eb"
                            : "#059669",
                          color: "#fff",
                          borderColor: isPartial
                            ? "#b45309"
                            : isOverdue
                            ? "#b91c1c"
                            : hasUpcoming
                            ? "#1d4ed8"
                            : "#047857",
                          fontWeight: "800",
                        }}
                        title={
                          isPartial
                            ? `Partial payment recorded (${money(paidSoFar)}). Collect remaining balance of ${money(monthlyDueAmount)}`
                            : isPending
                            ? `Collect pending EMI of ${money(monthlyDueAmount)} for Inst #${instNo}`
                            : `Collect EMI of ${money(monthlyDueAmount)}`
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          setPayEmiModal({
                            loanId: l.id,
                            emiId: emiId,
                            totalEmi: fullInstallmentEmi,
                            instNo: instNo,
                            remainingEmi: monthlyDueAmount,
                            currentMonthDue: currentMonthDueAmount,
                            carriedAmount,
                            pendingAmountForwarded: Number(dashDue?.pending_amount_forwarded || 0),
                            remainingInterest,
                            remainingPrincipal,
                          });
                          setPayForm({
                            interestPaid: remainingInterest,
                            principalPaid: remainingPrincipal,
                            carriedAmount: String(carriedAmount),
                            pendingAmount: "0",
                            fineAmount: "0",
                            collectedDate: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10),
                            paymentMethod: "CASH",
                            referenceNumber: "",
                            receiptNumber: "",
                          });
                        }}
                      >
                        {isPartial ? "Collect Part" : isPending ? "Collect Pending" : "Collect Due"}
                      </button>
                    ) : (
                      <button
                        className="payButton"
                        style={{
                          background: "#f1f5f9",
                          color: "#0f172a",
                          borderColor: "#cbd5e1",
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          openLoanDetails(l.id);
                        }}
                      >
                        Details
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!dashboardLoans.length && (
          <div className="empty">
            <div>
              <CarFront size={28} />
            </div>
            <b>
              No active vehicle loans found matching criteria. Click "+ New Vehicle Loan" above.
            </b>
          </div>
        )}
      </div>
    </section>
  );
}
