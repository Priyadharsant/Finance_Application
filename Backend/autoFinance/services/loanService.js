import { pool } from "../config/db.js";
import { createLedgerEntry } from "../../global_cash/services/globalCash.service.js";
import { listDocumentFiles } from "./storageService.js";
import crypto from "crypto";

let autoPaymentColumnsPromise;

export async function ensureAutoPaymentColumns() {
  if (!autoPaymentColumnsPromise) {
    autoPaymentColumnsPromise = (async () => {
      await pool.query(`ALTER TABLE autofinance_payments ADD COLUMN IF NOT EXISTS fine_amount NUMERIC(14,2) NOT NULL DEFAULT 0`);
      await pool.query(`ALTER TABLE autofinance_payments ADD COLUMN IF NOT EXISTS receipt_number VARCHAR(100)`);
    })().catch((error) => {
      autoPaymentColumnsPromise = null;
      throw error;
    });
  }
  await autoPaymentColumnsPromise;
}

async function getAvailableAutoBalance(client) {
  const ledgerRes = await client.query(`
    SELECT COALESCE(SUM(CASE
      WHEN direction = 'CREDIT' THEN amount
      WHEN direction = 'DEBIT' THEN -amount
      ELSE 0
    END), 0) AS balance
    FROM global_cash_ledger
    WHERE UPPER(COALESCE(source_module, '')) = 'AUTO'
  `);
  const expenseRes = await client.query(`
    SELECT COALESCE(SUM(amount), 0) AS expenses
    FROM expenses
    WHERE UPPER(COALESCE(category, 'GENERAL')) = 'AUTO'
  `);
  return Number(ledgerRes.rows[0]?.balance || 0) - Number(expenseRes.rows[0]?.expenses || 0);
}

export function addMonthsSafe(baseDate, months) {
  let y, m, d;
  if (typeof baseDate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(baseDate)) {
    const parts = baseDate.slice(0, 10).split('-').map(Number);
    y = parts[0];
    m = parts[1] - 1;
    d = parts[2];
  } else {
    const dt = new Date(baseDate);
    y = dt.getFullYear();
    m = dt.getMonth();
    d = dt.getDate();
  }

  const targetMonthTotal = m + months;
  const targetYear = y + Math.floor(targetMonthTotal / 12);
  const targetMonth = ((targetMonthTotal % 12) + 12) % 12;
  const maxDays = new Date(targetYear, targetMonth + 1, 0).getDate();
  const targetDay = Math.min(d, maxDays);

  const pad = (n) => String(n).padStart(2, '0');
  return `${targetYear}-${pad(targetMonth + 1)}-${pad(targetDay)}`;
}

export async function createLoanWithVehicle(data) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Acquire global lock to prevent concurrent over-allocation
    await client.query('SELECT pg_advisory_xact_lock(1001);');

    const {
      // customer details
      customerId,
      firstName,
      lastName,
      phone,
      email,
      address,
      city,
      state,
      // loan details
      loanTypeId,
      interestType, // FLAT or REDUCING
      loanAmount,
      interestRate,
      tenureMonths,
      startDate,
      // vehicle details
      vehicleType,
      make,
      model,
      year,
      registrationNumber,
      chassisNumber,
      engineNumber,
      insuranceDetails,
      incomeDue, documentFee, hirePurchase, taxAmount, insurance, insuranceFine, greenTax, fine, nationalTax, permit, brokerageCustomer, brokerageHand,
      brokerName, brokerPhone, brokerAddress, jaminName, jaminPhone, jaminRelation, jaminAddress,
      fundSource, partnerId, partnerInterestRate
    } = data;

    const startStr = startDate ? startDate.slice(0, 10) : new Date().toISOString().slice(0, 10);
    const endStr = addMonthsSafe(startStr, parseInt(tenureMonths || 12));

    // 0. Create Customer Inline if no customerId is provided
    let finalCustomerId = customerId;
    if (!finalCustomerId && firstName && lastName) {
      finalCustomerId = crypto.randomUUID();
      const customerCode = 'AUTO-' + Math.floor(10000 + Math.random() * 90000);
      const custQuery = `
        INSERT INTO autofinance_customers (id, customer_code, first_name, last_name, phone, email, address, city, state)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      `;
      await client.query(custQuery, [
        finalCustomerId,
        customerCode,
        firstName,
        lastName,
        phone || null,
        email || null,
        address || null,
        city || null,
        state || null
      ]);
    } else if (!finalCustomerId) {
      throw new Error("Customer ID or Customer details (First Name, Last Name) are required");
    }

    // Ensure columns exist and expenses table exists
    await client.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS interest_type VARCHAR(50) DEFAULT 'FLAT';`);
    await client.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS fees_details JSONB DEFAULT '{}'::jsonb;`);
    await client.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS total_payable NUMERIC(14,2);`);
    await client.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14,2) NOT NULL DEFAULT 0;`);
    await client.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount_forwarded NUMERIC(14,2) NOT NULL DEFAULT 0;`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS expenses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        expense_date DATE NOT NULL,
        amount NUMERIC(14,2) NOT NULL CHECK(amount > 0),
        category VARCHAR(50) NOT NULL DEFAULT 'GENERAL',
        expense_type VARCHAR(100) DEFAULT 'GENERAL',
        description TEXT NOT NULL,
        loan_id UUID NULL,
        finance_id UUID NULL,
        created_by UUID NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const feesDetailsObj = {
      incomeDue: Number(incomeDue||0), documentFee: Number(documentFee||0), hirePurchase: Number(hirePurchase||0),
      taxAmount: Number(taxAmount||0), insurance: Number(insurance||0), insuranceFine: Number(insuranceFine||0),
      greenTax: Number(greenTax||0), fine: Number(fine||0), nationalTax: Number(nationalTax||0),
      permit: Number(permit||0), brokerageCustomer: Number(brokerageCustomer||0), brokerageHand: Number(brokerageHand||0),
      brokerName: brokerName || "", brokerPhone: brokerPhone || "", brokerAddress: brokerAddress || "",
      jaminName: jaminName || "", jaminPhone: jaminPhone || "", jaminRelation: jaminRelation || "", jaminAddress: jaminAddress || "",
      fundSource: "GLOBAL",
      partnerId: null,
      partnerInterestRate: 0
    };

    const totalDeductions = feesDetailsObj.incomeDue + feesDetailsObj.documentFee + feesDetailsObj.hirePurchase + feesDetailsObj.taxAmount + feesDetailsObj.insurance + feesDetailsObj.insuranceFine + feesDetailsObj.greenTax + feesDetailsObj.fine + feesDetailsObj.nationalTax + feesDetailsObj.permit + feesDetailsObj.brokerageCustomer;
    const inHandAmount = Number(loanAmount) - totalDeductions;
    const handBrokerageAmount = Number(feesDetailsObj.brokerageHand || 0);
    const totalAutoCashRequired = inHandAmount + handBrokerageAmount;
    const availableAutoBalance = await getAvailableAutoBalance(client);

    if (totalAutoCashRequired > availableAutoBalance) {
      throw new Error(
        `Insufficient Auto Finance balance. Available: ₹${availableAutoBalance.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}; required: ₹${totalAutoCashRequired.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (customer payout plus hand brokerage).`,
      );
    }

    // 1. Insert Loan
    const loanQuery = `
      INSERT INTO autofinance_loans (
        customer_id, loan_type_id, interest_type, loan_amount, interest_rate, tenure_months, start_date, end_date, status, fees_details
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'ACTIVE', $9)
      RETURNING *;
    `;
    const loanRes = await client.query(loanQuery, [
      finalCustomerId,
      loanTypeId || null,
      interestType || 'FLAT',
      loanAmount,
      interestRate,
      tenureMonths,
      startStr,
      endStr,
      feesDetailsObj
    ]);
    const loan = loanRes.rows[0];
    await client.query(`UPDATE autofinance_loans SET total_payable = $1 WHERE id = $2`, [Number(data.totalPayable) || null, loan.id]);

    // Record this Auto loan's actual customer payout from the Auto cash balance.
    if (inHandAmount > 0) {
      await createLedgerEntry(client, {
        type: 'AUTO_LOAN_DISBURSEMENT',
        amount: inHandAmount,
        direction: 'DEBIT',
        sourceModule: 'AUTO',
        effectiveDate: startStr,
        referenceType: 'AUTO_LOAN',
        referenceId: loan.id,
        notes: `Auto Loan Disbursement (In-Hand) for Customer ${finalCustomerId}`
      });
    }

    // Record expense for brokerage provided by hand into expenses table (Category: AUTO)
    if (feesDetailsObj.brokerageHand > 0) {
      try {
        const customerDisplayName = (
          (firstName ? `${firstName} ${lastName || ''}` : '') ||
          data.customerName ||
          data.name ||
          'Customer'
        ).trim();
        const desc = `Brokerage Hand - ${customerDisplayName}`;
        await client.query(`
          INSERT INTO expenses (loan_id, expense_date, amount, category, expense_type, description, created_by)
          VALUES ($1, $2, $3, 'AUTO', 'BROKERAGE_HAND', $4, null)
        `, [loan.id, startStr, feesDetailsObj.brokerageHand, desc]);
      } catch(e) {
        console.error("Failed to insert brokerage expense into expenses table", e);
      }
    }

    // 2. Insert Vehicle (if vehicle details provided)
    let vehicle = null;
    if (make || model || registrationNumber) {
      // These columns are unique. Store missing optional identifiers as NULL
      // (which PostgreSQL permits more than once), not as a shared empty string.
      const normalizedChassisNumber = String(chassisNumber ?? "").trim() || null;
      const normalizedEngineNumber = String(engineNumber ?? "").trim() || null;
      const vehicleQuery = `
        INSERT INTO autofinance_vehicles (
          loan_id, vehicle_type, make, model, year, registration_number, chassis_number, engine_number, insurance_details
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *;
      `;
      const vehicleRes = await client.query(vehicleQuery, [
        loan.id,
        vehicleType || 'TWO_WHEELER',
        make || '',
        model || '',
        year ? parseInt(year) : new Date().getFullYear(),
        registrationNumber || `REG-${Date.now().toString().slice(-6)}`,
        normalizedChassisNumber,
        normalizedEngineNumber,
        insuranceDetails || ''
      ]);
      vehicle = vehicleRes.rows[0];
    }

    // 3. Generate EMI Schedule (FLAT vs REDUCING)
    const P = parseFloat(loanAmount);
    const ratePercent = parseFloat(interestRate);
    const n = parseInt(tenureMonths);
    const method = (interestType || 'FLAT').toUpperCase();
    const enteredTotalPayable = Number(data.totalPayable);
    const derivedInterest = method === 'FLAT'
      ? P * (ratePercent / 100) * n
      : (() => {
          if (ratePercent <= 0) return 0;
          const rate = ratePercent / 100;
          const emi = (P * rate * Math.pow(1 + rate, n)) / (Math.pow(1 + rate, n) - 1);
          return emi * n - P;
        })();
    const scheduleTotalPayable = Number.isFinite(enteredTotalPayable) && enteredTotalPayable > 0
      ? enteredTotalPayable
      : P + derivedInterest;
    if (scheduleTotalPayable < P) throw new Error('Total payable cannot be less than the loan principal.');
    const totalInterestPayable = scheduleTotalPayable - P;
    await client.query(`UPDATE autofinance_loans SET total_payable = $1 WHERE id = $2`, [scheduleTotalPayable, loan.id]);

    if (method === 'REDUCING') {
      const r = (ratePercent / 100);
      const hasTotalPayableOverride = Number.isFinite(Number(data.totalPayable)) && Number(data.totalPayable) > 0;
      let emi = 0;
      if (hasTotalPayableOverride) {
        emi = scheduleTotalPayable / n;
      } else if (r > 0) {
        emi = (P * r * Math.pow(1 + r, n)) / (Math.pow(1 + r, n) - 1);
      } else {
        emi = P / n;
      }
      let balance = P;

      for (let i = 1; i <= n; i++) {
        const dueDateStr = addMonthsSafe(startStr, i);

        let interestComp = hasTotalPayableOverride ? totalInterestPayable / n : (r > 0 ? balance * r : 0);
        let principalComp = hasTotalPayableOverride ? (P / n) : (emi - interestComp);

        // Absorb minor rounding discrepancy on final installment
        if (i === n) {
          principalComp = balance;
          emi = principalComp + interestComp;
        }

        balance -= principalComp;
        if (balance < 0) balance = 0;

        await client.query(`
          INSERT INTO autofinance_emi_schedules (
            loan_id, installment_number, due_date, principal_component, interest_component, total_emi, status
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'PENDING');
        `, [
          loan.id,
          i,
          dueDateStr,
          principalComp.toFixed(2),
          interestComp.toFixed(2),
          emi.toFixed(2)
        ]);
      }
    } else {
      // FLAT INTEREST
      const totalInterest = totalInterestPayable;
      const monthlyPrincipal = P / n;
      const monthlyInterest = totalInterest / n;
      const monthlyEMI = monthlyPrincipal + monthlyInterest;

      for (let i = 1; i <= n; i++) {
        const dueDateStr = addMonthsSafe(startStr, i);

        await client.query(`
          INSERT INTO autofinance_emi_schedules (
            loan_id, installment_number, due_date, principal_component, interest_component, total_emi, status
          )
          VALUES ($1, $2, $3, $4, $5, $6, 'PENDING');
        `, [
          loan.id,
          i,
          dueDateStr,
          monthlyPrincipal.toFixed(2),
          monthlyInterest.toFixed(2),
          monthlyEMI.toFixed(2)
        ]);
      }
    }

    await client.query('COMMIT');
    return { ...loan, vehicle };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function getAllLoans() {
  await ensureAutoPaymentColumns();
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount_forwarded NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  const query = `
    SELECT 
      l.*,
      CASE 
        WHEN l.status = 'COMPLETED' OR (COALESCE(s.total_dues_count, 0) > 0 AND COALESCE(s.pending_dues_count, 0) = 0) THEN 'COMPLETED'
        ELSE l.status
      END as status,
      c.first_name, c.last_name, c.phone, c.customer_code,
      lt.name as loan_type_name,
      v.vehicle_type, v.make, v.model, v.registration_number,
      COALESCE(s.total_interest, 0) AS total_interest,
      COALESCE(p.total_paid, s.schedule_total_paid, 0) as total_paid,
      COALESCE(p.total_fine_paid, 0) as total_fine_paid,
      p.last_collected_date,
      COALESCE(CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE s.pending_dues_count END, 0) as pending_dues_count,
      COALESCE(s.paid_dues_count, 0) as paid_dues_count,
      COALESCE(s.total_dues_count, l.tenure_months) as total_dues_count,
      COALESCE(CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE s.overdue_dues_count END, 0) as overdue_dues_count,
      CASE WHEN l.status = 'COMPLETED' THEN NULL ELSE next_emi.next_due_date END as next_due_date,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_amount END as next_emi_amount,
      CASE WHEN l.status = 'COMPLETED' THEN NULL ELSE next_emi.next_emi_id END as next_emi_id,
      CASE WHEN l.status = 'COMPLETED' THEN NULL ELSE next_emi.next_installment_number END as next_installment_number,
      CASE WHEN l.status = 'COMPLETED' THEN NULL ELSE next_emi.next_emi_status END as next_emi_status,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_total END as next_emi_total,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_pending_amount END as next_emi_pending_amount,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_collected END as next_emi_collected,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_interest END as next_emi_interest,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_principal END as next_emi_principal,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_paid_interest END as next_emi_paid_interest,
      CASE WHEN l.status = 'COMPLETED' THEN 0 ELSE next_emi.next_emi_paid_principal END as next_emi_paid_principal
    FROM autofinance_loans l
    JOIN autofinance_customers c ON l.customer_id = c.id
    LEFT JOIN autofinance_loan_types lt ON l.loan_type_id = lt.id
    LEFT JOIN autofinance_vehicles v ON l.id = v.loan_id
    LEFT JOIN (
      SELECT loan_id,
        SUM(amount_paid) as total_paid,
        SUM(COALESCE(fine_amount, 0)) as total_fine_paid,
        MAX(payment_date) as last_collected_date
      FROM autofinance_payments
      GROUP BY loan_id
    ) p ON l.id = p.loan_id
    LEFT JOIN (
      SELECT 
        loan_id,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') THEN 1 END) as pending_dues_count,
        COUNT(CASE WHEN status = 'PAID' THEN 1 END) as paid_dues_count,
        COUNT(id) as total_dues_count,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') AND due_date < CURRENT_DATE THEN 1 END) as overdue_dues_count,
        COALESCE(SUM(CASE WHEN status <> 'CANCELLED' THEN interest_component ELSE 0 END), 0) as total_interest,
        COALESCE(SUM(
          LEAST(COALESCE(paid_principal, 0), COALESCE(principal_component, 0)) +
          LEAST(COALESCE(paid_interest, 0), COALESCE(interest_component, 0)) +
          COALESCE(extra_principal_paid, 0)
        ), 0) as schedule_total_paid
      FROM autofinance_emi_schedules
      GROUP BY loan_id
    ) s ON l.id = s.loan_id
    LEFT JOIN (
      SELECT 
        loan_id,
        MIN(due_date) as next_due_date,
        (array_agg(GREATEST(0, total_emi - COALESCE(collected_amount, 0)) ORDER BY due_date ASC))[1] as next_emi_amount,
        (array_agg(id ORDER BY due_date ASC))[1] as next_emi_id,
        (array_agg(installment_number ORDER BY due_date ASC))[1] as next_installment_number,
        (array_agg(status ORDER BY due_date ASC))[1] as next_emi_status,
        (array_agg(total_emi ORDER BY due_date ASC))[1] as next_emi_total,
        (array_agg(COALESCE(pending_amount, 0) ORDER BY due_date ASC))[1] as next_emi_pending_amount,
        (array_agg(COALESCE(collected_amount, 0) ORDER BY due_date ASC))[1] as next_emi_collected,
        (array_agg(interest_component ORDER BY due_date ASC))[1] as next_emi_interest,
        (array_agg(principal_component ORDER BY due_date ASC))[1] as next_emi_principal,
        (array_agg(COALESCE(paid_interest, 0) ORDER BY due_date ASC))[1] as next_emi_paid_interest,
        (array_agg(COALESCE(paid_principal, 0) ORDER BY due_date ASC))[1] as next_emi_paid_principal
      FROM autofinance_emi_schedules
      WHERE status IN ('PENDING', 'PARTIAL')
      GROUP BY loan_id
    ) next_emi ON l.id = next_emi.loan_id
    ORDER BY l.start_date ASC, l.created_at ASC;
  `;
  const result = await pool.query(query);
  return result.rows;
}

export async function getLoanDetails(loanId) {
  await ensureAutoPaymentColumns();
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount_forwarded NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS total_payable NUMERIC(14,2);`);
  const loanQuery = `
    SELECT 
      l.*,
      c.first_name, c.last_name, c.phone, c.email, c.address, c.customer_code,
      lt.name as loan_type_name,
      v.vehicle_type, v.make, v.model, v.year, v.registration_number, v.chassis_number, v.engine_number, v.insurance_details
    FROM autofinance_loans l
    JOIN autofinance_customers c ON l.customer_id = c.id
    LEFT JOIN autofinance_loan_types lt ON l.loan_type_id = lt.id
    LEFT JOIN autofinance_vehicles v ON l.id = v.loan_id
    WHERE l.id = $1;
  `;

  const scheduleQuery = `
    SELECT 
      *,
      principal_component AS scheduled_principal,
      interest_component AS scheduled_interest,
      total_emi AS scheduled_emi,
      
      (
        LEAST(COALESCE(paid_principal, 0), COALESCE(principal_component, 0)) +
        LEAST(COALESCE(paid_interest, 0), COALESCE(interest_component, 0))
      ) AS scheduled_amount_paid,
      
      GREATEST(COALESCE(principal_component, 0) - COALESCE(paid_principal, 0), 0) AS remaining_principal,
      
      GREATEST(COALESCE(interest_component, 0) - COALESCE(paid_interest, 0), 0) AS remaining_interest,
      
      GREATEST(COALESCE(total_emi, 0) - COALESCE(collected_amount, 0), 0) AS remaining_emi_amount,
      GREATEST(COALESCE(total_emi, 0) - COALESCE(collected_amount, 0), 0) AS remaining_collection_amount,
      
      (
        COALESCE(collected_amount, 0) + COALESCE(extra_principal_paid, 0)
      ) AS total_cash_collected

    FROM autofinance_emi_schedules
    WHERE loan_id = $1
    ORDER BY installment_number ASC;
  `;

  const paymentsQuery = `
    SELECT * FROM autofinance_payments
    WHERE loan_id = $1
    ORDER BY payment_date ASC, created_at ASC;
  `;

  const [loanRes, scheduleRes, paymentsRes, documents] = await Promise.all([
    pool.query(loanQuery, [loanId]),
    pool.query(scheduleQuery, [loanId]),
    pool.query(paymentsQuery, [loanId]),
    listDocumentFiles(loanId).catch(() => []),
  ]);

  if (!loanRes.rows[0]) return null;

  return {
    loan: loanRes.rows[0],
    schedules: scheduleRes.rows,
    payments: paymentsRes.rows,
    documents: documents || [],
  };
}

export async function getDueInstallments() {
  await pool.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS interest_type VARCHAR(50) DEFAULT 'FLAT';`);
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount_forwarded NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await pool.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS total_payable NUMERIC(14,2);`);
  const query = `
    SELECT 
      s.*,
      GREATEST(0, s.total_emi - COALESCE(s.collected_amount, 0)) AS remaining_emi_amount,
      GREATEST(0, s.interest_component - COALESCE(s.paid_interest, 0)) AS remaining_interest,
      GREATEST(0, s.principal_component - COALESCE(s.paid_principal, 0)) AS remaining_principal,
      l.customer_id, l.loan_amount, l.tenure_months,
      l.total_payable,
      c.first_name, c.last_name, c.phone, c.customer_code,
      v.make, v.model, v.registration_number, v.vehicle_type,
      COALESCE(ls.pending_dues_count, 0) as pending_dues_count,
      COALESCE(ls.paid_dues_count, 0) as paid_dues_count,
      COALESCE(ls.total_dues_count, l.tenure_months) as total_dues_count,
      COALESCE(ls.outstanding_due_count, 0) as outstanding_due_count,
      COALESCE(ls.overdue_due_count, 0) as overdue_due_count,
      COALESCE(ls.today_due_count, 0) as today_due_count
    FROM autofinance_emi_schedules s
    JOIN autofinance_loans l ON s.loan_id = l.id
    JOIN autofinance_customers c ON l.customer_id = c.id
    LEFT JOIN autofinance_vehicles v ON l.id = v.loan_id
    LEFT JOIN (
      SELECT 
        loan_id,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') THEN 1 END) as pending_dues_count,
        COUNT(CASE WHEN status = 'PAID' THEN 1 END) as paid_dues_count,
        COUNT(id) as total_dues_count,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') AND due_date <= CURRENT_DATE THEN 1 END) as outstanding_due_count,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') AND due_date < CURRENT_DATE THEN 1 END) as overdue_due_count,
        COUNT(CASE WHEN status IN ('PENDING', 'PARTIAL') AND due_date = CURRENT_DATE THEN 1 END) as today_due_count
      FROM autofinance_emi_schedules
      GROUP BY loan_id
    ) ls ON s.loan_id = ls.loan_id
    WHERE s.status IN ('PENDING', 'PARTIAL') AND s.due_date <= CURRENT_DATE AND l.status = 'ACTIVE'
    ORDER BY s.due_date ASC, s.installment_number ASC;
  `;
  const res = await pool.query(query);
  return res.rows;
}

export async function getAutoFinanceOverview() {
  await ensureAutoPaymentColumns();
  // 1. Isolated counts/sums to completely eliminate multi-table Cartesian multiplication
  const query = `
    SELECT
      (SELECT COUNT(*) FROM autofinance_loans) as total_loans,
      (SELECT COALESCE(SUM(loan_amount), 0) FROM autofinance_loans) as total_disbursed,
      (SELECT COALESCE(SUM(
        COALESCE((fees_details->>'documentFee')::numeric, 0) +
        COALESCE((fees_details->>'hirePurchase')::numeric, 0) +
        COALESCE((fees_details->>'taxAmount')::numeric, 0) +
        COALESCE((fees_details->>'insurance')::numeric, 0) +
        COALESCE((fees_details->>'insuranceFine')::numeric, 0) +
        COALESCE((fees_details->>'greenTax')::numeric, 0) +
        COALESCE((fees_details->>'fine')::numeric, 0) +
        COALESCE((fees_details->>'nationalTax')::numeric, 0) +
        COALESCE((fees_details->>'permit')::numeric, 0) +
        COALESCE((fees_details->>'brokerageCustomer')::numeric, 0) +
        COALESCE((fees_details->>'incomeDue')::numeric, 0)
      ), 0) FROM autofinance_loans WHERE status <> 'CANCELLED') as total_fees_deducted,
      (SELECT COUNT(*) FROM autofinance_customers) as total_customers,
      (SELECT COALESCE(SUM(amount_paid + COALESCE(fine_amount, 0)), 0) FROM autofinance_payments) as total_collected,
      (SELECT COALESCE(SUM(fine_amount), 0) FROM autofinance_payments) as total_fine_collected,
      (SELECT COALESCE(SUM(amount_paid), 0) FROM autofinance_payments) as total_loan_repayments,
      (SELECT COALESCE(SUM(p.amount_paid), 0) FROM autofinance_payments p JOIN autofinance_loans l ON p.loan_id = l.id WHERE l.status = 'ACTIVE') as total_loan_repayments_active,
      (SELECT COUNT(*) FROM autofinance_vehicles) as total_vehicles,
      (SELECT COUNT(*) FROM autofinance_vehicles WHERE vehicle_type = 'TWO_WHEELER') as two_wheeler_count,
      (SELECT COUNT(*) FROM autofinance_vehicles WHERE vehicle_type = 'CAR') as car_count,
      (SELECT COUNT(*) FROM autofinance_vehicles WHERE vehicle_type = 'COMMERCIAL') as commercial_count,
      (SELECT COUNT(*) FROM autofinance_loans WHERE status = 'ACTIVE') as active_loans,
      (SELECT COUNT(*) FROM autofinance_loans WHERE status = 'COMPLETED') as completed_loans;
  `;
  const res = await pool.query(query);
  const row = res.rows[0] || {};

  // 2. Schedule totals: all-time portfolio for expected/profit, ACTIVE-only for remaining/due/overdue
  const schedQuery = `
    SELECT 
      COALESCE(SUM(s.total_emi), 0) as total_expected_emi,
      COALESCE(SUM(s.interest_component), 0) as total_expected_interest,
      COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' THEN s.total_emi ELSE 0 END), 0) as total_expected_emi_active,
      COUNT(CASE WHEN l.status = 'ACTIVE' AND s.status IN ('PENDING', 'PARTIAL') THEN 1 END) as pending_installments,
      COUNT(CASE WHEN l.status = 'ACTIVE' AND s.status = 'PAID' THEN 1 END) as paid_installments,
      
      -- TODAY DUE (Remaining balance on pending/partial due today)
      COALESCE(SUM(
        CASE 
          WHEN l.status = 'ACTIVE' AND s.due_date = CURRENT_DATE AND s.status IN ('PENDING', 'PARTIAL') 
          THEN GREATEST(0, s.total_emi - COALESCE(s.collected_amount, 0)) 
          ELSE 0 
        END
      ), 0) as today_due_amount,
      COUNT(CASE WHEN l.status = 'ACTIVE' AND s.due_date = CURRENT_DATE AND s.status IN ('PENDING', 'PARTIAL') THEN 1 END) as today_due_count,
      
      -- OUTSTANDING OVERDUE (Remaining balance on pending/partial due on or before today)
      COALESCE(SUM(
        CASE 
          WHEN l.status = 'ACTIVE' AND s.due_date <= CURRENT_DATE AND s.status IN ('PENDING', 'PARTIAL') 
          THEN GREATEST(0, s.total_emi - COALESCE(s.collected_amount, 0)) 
          ELSE 0 
        END
      ), 0) as overdue_amount,
      COUNT(CASE WHEN l.status = 'ACTIVE' AND s.due_date <= CURRENT_DATE AND s.status IN ('PENDING', 'PARTIAL') THEN 1 END) as overdue_count
    FROM autofinance_emi_schedules s
    JOIN autofinance_loans l ON s.loan_id = l.id;
  `;
  const schedRes = await pool.query(schedQuery);
  const schedRow = schedRes.rows[0] || {};

  const totalDisbursed = parseFloat(row.total_disbursed || 0);
  const totalCollected = parseFloat(row.total_collected || 0);
  const totalLoanRepayments = parseFloat(row.total_loan_repayments || 0);
  const totalLoanRepaymentsActive = parseFloat(row.total_loan_repayments_active || 0);
  const totalExpected = parseFloat(schedRow.total_expected_emi || (totalDisbursed * 1.2));
  const totalExpectedActive = parseFloat(schedRow.total_expected_emi_active || 0);
  const totalProfit = parseFloat(schedRow.total_expected_interest || (totalExpected - totalDisbursed));
  const remaining = Math.max(0, totalExpectedActive - totalLoanRepaymentsActive);
  const recoveryRate = totalExpected > 0 ? ((totalLoanRepayments / totalExpected) * 100).toFixed(1) : '0.0';

  // Capital & Expenses dedicated for Auto Finance
  let autoCapital = 0;
  let autoExpenses = 0;
  try {
    const capRes = await pool.query(`
      SELECT COALESCE(SUM(CASE 
        WHEN transaction_type IN ('CONTRIBUTION', 'CAPITAL_DEPOSIT', 'ADJUSTMENT_INCREASE') THEN amount 
        WHEN transaction_type IN ('WITHDRAWAL', 'CAPITAL_WITHDRAWAL', 'ADJUSTMENT_DECREASE', 'CAPITAL_EXIT') THEN -amount 
        ELSE 0 END), 0) AS auto_capital
      FROM partner_capital_transactions
      WHERE UPPER(COALESCE(target_module, 'DAILY')) = 'AUTO';
    `);
    autoCapital = parseFloat(capRes.rows[0]?.auto_capital || 0);

    const expRes = await pool.query(`
      SELECT COALESCE(SUM(amount), 0) AS auto_expenses
      FROM expenses
      WHERE UPPER(COALESCE(category, 'GENERAL')) = 'AUTO';
    `);
    autoExpenses = parseFloat(expRes.rows[0]?.auto_expenses || 0);
  } catch (err) {
    console.error("Error fetching auto capital/expenses:", err);
  }

  const totalFeesDeducted = parseFloat(row.total_fees_deducted || 0);
  const netDisbursed = Math.max(0, totalDisbursed - totalFeesDeducted);
  const autoKaiIruppu = (autoCapital + totalCollected) - (netDisbursed + autoExpenses);

  return {
    ...row,
    total_capital: autoCapital,
    expenses: autoExpenses,
    kai_iruppu: autoKaiIruppu,
    total_finance_amount: totalExpected,
    gross_finance_amount: totalExpected,
    disbursed: totalDisbursed,
    collected: totalCollected,
    total_expected: totalExpected,
    total_profit: totalProfit,
    profit: totalProfit,
    remaining: remaining,
    receivable: remaining,
    recovery_rate: recoveryRate,
    pending_installments: schedRow.pending_installments || 0,
    paid_installments: schedRow.paid_installments || 0,
    today_due_amount: parseFloat(schedRow.today_due_amount || 0),
    today_due_count: parseInt(schedRow.today_due_count || 0),
    overdue_amount: parseFloat(schedRow.overdue_amount || 0),
    overdue_count: parseInt(schedRow.overdue_count || 0)
  };
}

export async function rescheduleFutureEMIs(clientOrLoanId, maybeLoanId) {
  let client;
  let loanId;
  if (maybeLoanId !== undefined) {
    client = clientOrLoanId;
    loanId = maybeLoanId;
  } else {
    client = pool;
    loanId = clientOrLoanId;
  }
  if (!client || typeof client.query !== 'function') {
    client = pool;
  }
  await client.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await client.query(`ALTER TABLE autofinance_emi_schedules ADD COLUMN IF NOT EXISTS pending_amount_forwarded NUMERIC(14,2) NOT NULL DEFAULT 0;`);
  await client.query(`ALTER TABLE autofinance_loans ADD COLUMN IF NOT EXISTS total_payable NUMERIC(14,2);`);
  // 1. Fetch Loan Details
  const loanRes = await client.query(
    `SELECT loan_amount, interest_rate, tenure_months, interest_type, total_payable FROM autofinance_loans WHERE id = $1`,
    [loanId]
  );
  if (!loanRes.rows[0]) return;
  
  const loan = loanRes.rows[0];
  const P_initial = parseFloat(loan.loan_amount);
  const ratePercent = parseFloat(loan.interest_rate);
  const n_total = parseInt(loan.tenure_months);
  const isReducing = loan.interest_type === 'REDUCING';
  const storedTotalPayable = Number(loan.total_payable || 0);
  const isTotalOverride = storedTotalPayable > 0;

  // 2. Fetch all schedules
  const schedRes = await client.query(
    `SELECT * FROM autofinance_emi_schedules 
     WHERE loan_id = $1 
     ORDER BY installment_number ASC`,
    [loanId]
  );
  
  const schedules = schedRes.rows;
  
  let totalPrincipalPaid = 0;
  let totalInterestPaid = 0;
  let unpaidPrincipalInPartials = 0;
  let unpaidInterestInPartials = 0;
  const pendingSchedules = [];

  for (const s of schedules) {
    const pPaid = Number(s.paid_principal || 0);
    const iPaid = Number(s.paid_interest || 0);
    const ePaid = Number(s.extra_principal_paid || 0);
    
    totalPrincipalPaid += pPaid + ePaid;
    totalInterestPaid += iPaid;
    
    if (s.status === 'PARTIAL') {
      const pComp = Number(s.principal_component || 0);
      const iComp = Number(s.interest_component || 0);
      unpaidPrincipalInPartials += Math.max(0, pComp - pPaid);
      unpaidInterestInPartials += Math.max(0, iComp - iPaid);
    } else if (s.status === 'PENDING') {
      pendingSchedules.push(s);
    }
  }

  // Automatic Loan Completion Check:
  // If no schedules are pending/partial OR if total principal paid has covered the original loan amount
  const hasUnsettled = schedules.some(s => s.status === 'PENDING' || s.status === 'PARTIAL');
  const principalRemaining = P_initial - totalPrincipalPaid;

  if (!hasUnsettled || principalRemaining <= 0.01) {
    if (principalRemaining <= 0.01) {
      await client.query(
        `UPDATE autofinance_emi_schedules 
         SET principal_component = 0, interest_component = 0, total_emi = 0, status = 'CANCELLED'
         WHERE loan_id = $1 AND status IN ('PENDING', 'PARTIAL')`,
        [loanId]
      );
    }
    await client.query(
      `UPDATE autofinance_loans SET status = 'COMPLETED', updated_at = NOW() WHERE id = $1`,
      [loanId]
    );
    return;
  } else {
    await client.query(
      `UPDATE autofinance_loans SET status = 'ACTIVE', updated_at = NOW() WHERE id = $1 AND status = 'COMPLETED'`,
      [loanId]
    );
  }
  
  const n_pending = pendingSchedules.length;
  if (n_pending === 0) return; // Nothing to reschedule

  // Carried shortfalls are collected as an add-on in their next installment.
  // They are not principal and must not reduce the loan principal distributed
  // across later installments.
  let principalToDistribute = P_initial - totalPrincipalPaid - unpaidPrincipalInPartials;
  if (principalToDistribute < 0) principalToDistribute = 0;

  // 3. Recalculate & Update Pending Schedules
  if (isReducing) {
    const r = (ratePercent / 100);
    let newEmi = 0;
    
    if (principalToDistribute > 0) {
      if (isTotalOverride) {
        newEmi = (principalToDistribute + Math.max(0, storedTotalPayable - P_initial - totalInterestPaid - unpaidInterestInPartials)) / n_pending;
      } else if (r > 0) {
        newEmi = (principalToDistribute * r * Math.pow(1 + r, n_pending)) / (Math.pow(1 + r, n_pending) - 1);
      } else {
        newEmi = principalToDistribute / n_pending;
      }
    }
    
    let currentBalance = principalToDistribute;
    
    for (let i = 0; i < n_pending; i++) {
      const pending = pendingSchedules[i];
      let interestComp = isTotalOverride ? Math.max(0, (storedTotalPayable - P_initial - totalInterestPaid - unpaidInterestInPartials) / n_pending) : (r > 0 ? currentBalance * r : 0);
      let principalComp = principalToDistribute > 0 ? newEmi - interestComp : 0;
      
      // Handle the final installment to absorb rounding differences
      if (i === n_pending - 1) {
        principalComp = currentBalance;
      }
      
      currentBalance -= principalComp;
      if (currentBalance < 0) currentBalance = 0;
      const totalEmi = principalComp + interestComp;
      
      await client.query(
        `UPDATE autofinance_emi_schedules 
         SET principal_component = $1, interest_component = $2, total_emi = $3 + COALESCE(pending_amount, 0)
         WHERE id = $4`,
        [principalComp.toFixed(2), interestComp.toFixed(2), totalEmi.toFixed(2), pending.id]
      );
    }
  } else {
    // FLAT INTEREST
    const totalContractualInterest = isTotalOverride ? storedTotalPayable - P_initial : P_initial * (ratePercent / 100) * n_total;
    let interestToDistribute = totalContractualInterest - totalInterestPaid - unpaidInterestInPartials;
    if (interestToDistribute < 0) interestToDistribute = 0;

    let distributedPrincipal = 0;
    let distributedInterest = 0;

    for (let i = 0; i < n_pending; i++) {
      const pending = pendingSchedules[i];
      let monthlyPrincipal = principalToDistribute / n_pending;
      let monthlyInterest = interestToDistribute / n_pending;

      // Absorb rounding differences on final installment
      if (i === n_pending - 1) {
        monthlyPrincipal = principalToDistribute - distributedPrincipal;
        monthlyInterest = interestToDistribute - distributedInterest;
      } else {
        // Round to 2 decimals to match normal exact distribution
        monthlyPrincipal = Math.round(monthlyPrincipal * 100) / 100;
        monthlyInterest = Math.round(monthlyInterest * 100) / 100;
      }

      distributedPrincipal += monthlyPrincipal;
      distributedInterest += monthlyInterest;

      const newTotalEmi = monthlyPrincipal + monthlyInterest;

      await client.query(
        `UPDATE autofinance_emi_schedules 
         SET principal_component = $1, interest_component = $2, total_emi = $3 + COALESCE(pending_amount, 0)
         WHERE id = $4`,
        [monthlyPrincipal.toFixed(2), monthlyInterest.toFixed(2), newTotalEmi.toFixed(2), pending.id]
      );
    }
  }

  // 4. Check for Loan Completion if all principal has been distributed/absorbed
  if (principalToDistribute <= 0) {
    await client.query(
      `UPDATE autofinance_emi_schedules 
       SET principal_component = 0, interest_component = 0, total_emi = 0, status = 'CANCELLED'
       WHERE loan_id = $1 AND status IN ('PENDING', 'PARTIAL')`,
      [loanId]
    );

    await client.query(
      `UPDATE autofinance_loans SET status = 'COMPLETED', updated_at = NOW() WHERE id = $1`,
      [loanId]
    );
  }
}

/**
 * Reconciles schedule accounting and autofinance_payments ledger for an entire loan.
 * Ensures total_emi = P + I, breakdown (interest, principal, extra) is mathematically sound,
 * and autofinance_payments matches collected installments 1-to-1.
 */
export async function reconcileLoanAccounting(client, loanId) {
  const loanRes = await client.query(
    `SELECT id, loan_amount, interest_rate, tenure_months, interest_type, status FROM autofinance_loans WHERE id = $1`,
    [loanId]
  );
  if (!loanRes.rows[0]) return;

  const schedRes = await client.query(
    `SELECT id, installment_number, principal_component, interest_component, total_emi, collected_amount, paid_principal, paid_interest, extra_principal_paid, status
     FROM autofinance_emi_schedules
     WHERE loan_id = $1
     ORDER BY installment_number ASC`,
    [loanId]
  );

  for (const s of schedRes.rows) {
    const pComp = Number(s.principal_component || 0);
    const iComp = Number(s.interest_component || 0);
    const contractualEmi = Number((pComp + iComp).toFixed(2));

    const rawCol = s.collected_amount;
    const colAmt = (rawCol === null || rawCol === '' || isNaN(Number(rawCol))) ? 0 : Math.max(0, Number(Number(rawCol).toFixed(2)));

    let paidInterest = 0;
    let paidPrincipal = 0;
    let extraPrincipal = 0;
    let newStatus = 'PENDING';

    if (colAmt > 0) {
      let rem = colAmt;
      paidInterest = Number(Math.min(rem, iComp).toFixed(2));
      rem = Number((rem - paidInterest).toFixed(2));
      paidPrincipal = Number(Math.min(rem, pComp).toFixed(2));
      rem = Number((rem - paidPrincipal).toFixed(2));
      extraPrincipal = Number(Math.max(0, rem).toFixed(2));

      const isFullyPaid = (paidInterest >= iComp - 0.01) && (paidPrincipal >= pComp - 0.01) && contractualEmi > 0;
      newStatus = isFullyPaid ? 'PAID' : 'PARTIAL';
    }

    await client.query(
      `UPDATE autofinance_emi_schedules
       SET total_emi = $1,
           collected_amount = $2,
           paid_interest = $3,
           paid_principal = $4,
           extra_principal_paid = $5,
           status = $6
       WHERE id = $7`,
      [
        contractualEmi,
        colAmt > 0 ? colAmt : null,
        paidInterest,
        paidPrincipal,
        extraPrincipal,
        newStatus,
        s.id
      ]
    );

    if (colAmt > 0) {
      const payRes = await client.query(
        `SELECT id FROM autofinance_payments WHERE emi_id = $1 ORDER BY created_at ASC`,
        [s.id]
      );
      if (payRes.rows.length > 0) {
        const primaryId = payRes.rows[0].id;
        await client.query(
          `UPDATE autofinance_payments
           SET amount_paid = $1, principal_paid = $2, interest_paid = $3, extra_principal_paid = $4, payment_date = CURRENT_DATE
           WHERE id = $5`,
          [colAmt, paidPrincipal, paidInterest, extraPrincipal, primaryId]
        );
        if (payRes.rows.length > 1) {
          const duplicateIds = payRes.rows.slice(1).map((r) => r.id);
          await client.query(`DELETE FROM autofinance_payments WHERE id = ANY($1)`, [duplicateIds]);
        }
      } else {
        await client.query(
          `INSERT INTO autofinance_payments (
            loan_id, emi_id, payment_date, amount_paid, principal_paid, interest_paid, extra_principal_paid, payment_method, reference_number
          ) VALUES ($1, $2, CURRENT_DATE, $3, $4, $5, $6, 'CASH', 'Table Studio Sync')`,
          [loanId, s.id, colAmt, paidPrincipal, paidInterest, extraPrincipal]
        );
      }
    } else {
      await client.query(`DELETE FROM autofinance_payments WHERE emi_id = $1`, [s.id]);
    }
  }

  await rescheduleFutureEMIs(client, loanId);
}



