export async function getAvailableCapital(client) {
  const query = `
    SELECT 
      COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END), 0) AS available_capital
    FROM global_cash_ledger;
  `;
  const res = await client.query(query);
  const grossCapital = parseFloat(res.rows[0].available_capital || 0);

  let totalExpenses = 0;
  try {
    const expRes = await client.query(`SELECT COALESCE(SUM(amount), 0) AS total_expenses FROM expenses;`);
    totalExpenses = parseFloat(expRes.rows[0].total_expenses || 0);
  } catch (e) {
    totalExpenses = 0;
  }

  return grossCapital - totalExpenses;
}

export async function getMonthlyStats(client) {
  const query = `
    WITH months AS (
      SELECT DISTINCT TO_CHAR(effective_date, 'YYYY-MM') as month_label FROM global_cash_ledger WHERE effective_date IS NOT NULL
      UNION
      SELECT DISTINCT TO_CHAR(collection_date, 'YYYY-MM') as month_label FROM daily_finance_payments WHERE collection_date IS NOT NULL
      UNION
      SELECT DISTINCT TO_CHAR(finance_date, 'YYYY-MM') as month_label FROM daily_finance_accounts WHERE finance_date IS NOT NULL
      UNION
      SELECT DISTINCT TO_CHAR(payment_date, 'YYYY-MM') as month_label FROM autofinance_payments WHERE payment_date IS NOT NULL
      UNION
      SELECT DISTINCT TO_CHAR(start_date, 'YYYY-MM') as month_label FROM autofinance_loans WHERE start_date IS NOT NULL
      UNION
      SELECT TO_CHAR(CURRENT_DATE, 'YYYY-MM')
    ),
    ledger_partner AS (
      SELECT 
        TO_CHAR(effective_date, 'YYYY-MM') as month_label,
        SUM(CASE WHEN source_module IN ('GLOBAL_CASH', 'GLOBAL') AND direction = 'CREDIT' THEN amount ELSE 0 END) as global_in,
        SUM(CASE WHEN source_module IN ('GLOBAL_CASH', 'GLOBAL') AND direction = 'DEBIT' THEN amount ELSE 0 END) as global_out
      FROM global_cash_ledger
      GROUP BY TO_CHAR(effective_date, 'YYYY-MM')
    ),
    daily_stats AS (
      SELECT
        m.month_label,
        COALESCE(dp.collected, 0) as daily_in,
        COALESCE(da.disbursed, 0) as daily_out
      FROM months m
      LEFT JOIN (
        SELECT
          TO_CHAR(effective_date, 'YYYY-MM') as month_label,
          SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE -amount END) as collected
        FROM global_cash_ledger
        WHERE source_module = 'DAILY'
          AND type IN ('DAILY_COLLECTION', 'ADJUSTMENT')
          AND reference_type IN ('DAILY_PAYMENT', 'LOAN_CLOSURE')
        GROUP BY TO_CHAR(effective_date, 'YYYY-MM')
      ) dp ON m.month_label = dp.month_label
      LEFT JOIN (
        SELECT
          TO_CHAR(effective_date, 'YYYY-MM') as month_label,
          SUM(amount) as disbursed
        FROM global_cash_ledger
        WHERE source_module = 'DAILY'
          AND type = 'DAILY_LOAN_DISBURSEMENT'
          AND direction = 'DEBIT'
        GROUP BY TO_CHAR(effective_date, 'YYYY-MM')
      ) da ON m.month_label = da.month_label
    ),
    auto_stats AS (
      SELECT
        m.month_label,
        COALESCE(ap.collected, 0) as auto_in,
        COALESCE(al.disbursed, 0) as auto_out
      FROM months m
      LEFT JOIN (
        SELECT 
          TO_CHAR(payment_date, 'YYYY-MM') as month_label,
          SUM(amount_paid) as collected
        FROM autofinance_payments
        GROUP BY TO_CHAR(payment_date, 'YYYY-MM')
      ) ap ON m.month_label = ap.month_label
      LEFT JOIN (
        SELECT 
          TO_CHAR(start_date, 'YYYY-MM') as month_label,
          SUM(loan_amount) as disbursed
        FROM autofinance_loans
        WHERE status <> 'REJECTED'
        GROUP BY TO_CHAR(start_date, 'YYYY-MM')
      ) al ON m.month_label = al.month_label
    )
    SELECT 
      m.month_label,
      COALESCE(lp.global_in, 0) as global_in,
      COALESCE(lp.global_out, 0) as global_out,
      COALESCE(ats.auto_in, 0) as auto_in,
      COALESCE(ats.auto_out, 0) as auto_out,
      COALESCE(ds.daily_in, 0) as daily_in,
      COALESCE(ds.daily_out, 0) as daily_out,
      (COALESCE(lp.global_in, 0) + COALESCE(ats.auto_in, 0) + COALESCE(ds.daily_in, 0)) as total_in,
      (COALESCE(lp.global_out, 0) + COALESCE(ats.auto_out, 0) + COALESCE(ds.daily_out, 0)) as total_out
    FROM months m
    LEFT JOIN ledger_partner lp ON m.month_label = lp.month_label
    LEFT JOIN daily_stats ds ON m.month_label = ds.month_label
    LEFT JOIN auto_stats ats ON m.month_label = ats.month_label
    WHERE m.month_label IS NOT NULL
    ORDER BY m.month_label ASC;
  `;
  const res = await client.query(query);
  
  let currentCashIrupu = 0;
  let currentAutoInvestment = 0;
  let currentDailyInvestment = 0;
  
  const stats = res.rows.map(row => {
    const openingCash = currentCashIrupu;
    const openingAutoInv = currentAutoInvestment;
    const openingDailyInv = currentDailyInvestment;

    const netCash = parseFloat(row.total_in) - parseFloat(row.total_out);
    const closingCash = openingCash + netCash;

    // Auto Investment: OUT (disbursed) increases investment, IN (collected) decreases it
    const netAutoInv = parseFloat(row.auto_out) - parseFloat(row.auto_in);
    const closingAutoInv = openingAutoInv + netAutoInv;

    const netDailyInv = parseFloat(row.daily_out) - parseFloat(row.daily_in);
    const closingDailyInv = openingDailyInv + netDailyInv;

    currentCashIrupu = closingCash;
    currentAutoInvestment = closingAutoInv;
    currentDailyInvestment = closingDailyInv;

    return {
      month: row.month_label,
      openingCash,
      closingCash,
      openingAutoInv,
      closingAutoInv,
      openingDailyInv,
      closingDailyInv,
      autoIn: parseFloat(row.auto_in),
      autoOut: parseFloat(row.auto_out),
      dailyIn: parseFloat(row.daily_in),
      dailyOut: parseFloat(row.daily_out),
      globalIn: parseFloat(row.global_in),
      globalOut: parseFloat(row.global_out),
      totalIn: parseFloat(row.total_in),
      totalOut: parseFloat(row.total_out),
    };
  });

  return stats.reverse(); // Latest month first
}

export async function getCapitalBreakdown(client) {
  const ledgerRes = await client.query(`
    SELECT 
      COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE 0 END), 0) AS total_credits,
      COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END), 0) AS total_debits,
      COALESCE(SUM(CASE WHEN direction = 'CREDIT' THEN amount ELSE 0 END), 0) -
      COALESCE(SUM(CASE WHEN direction = 'DEBIT' THEN amount ELSE 0 END), 0) AS gross_capital
    FROM global_cash_ledger;
  `);

  // Capital breakdown across Daily and Auto
  let capitalData = { totalCapital: 0, dailyCapital: 0, autoCapital: 0 };
  try {
    const capRes = await client.query(`
      SELECT
        COALESCE(SUM(CASE 
          WHEN transaction_type IN ('CONTRIBUTION', 'CAPITAL_DEPOSIT', 'ADJUSTMENT_INCREASE') THEN amount 
          WHEN transaction_type IN ('WITHDRAWAL', 'CAPITAL_WITHDRAWAL', 'ADJUSTMENT_DECREASE', 'CAPITAL_EXIT') THEN -amount 
          ELSE 0 END), 0) AS total_capital,
        COALESCE(SUM(CASE 
          WHEN UPPER(COALESCE(target_module, 'DAILY')) = 'DAILY' AND transaction_type IN ('CONTRIBUTION', 'CAPITAL_DEPOSIT', 'ADJUSTMENT_INCREASE') THEN amount 
          WHEN UPPER(COALESCE(target_module, 'DAILY')) = 'DAILY' AND transaction_type IN ('WITHDRAWAL', 'CAPITAL_WITHDRAWAL', 'ADJUSTMENT_DECREASE', 'CAPITAL_EXIT') THEN -amount 
          ELSE 0 END), 0) AS daily_capital,
        COALESCE(SUM(CASE 
          WHEN UPPER(COALESCE(target_module, 'DAILY')) = 'AUTO' AND transaction_type IN ('CONTRIBUTION', 'CAPITAL_DEPOSIT', 'ADJUSTMENT_INCREASE') THEN amount 
          WHEN UPPER(COALESCE(target_module, 'DAILY')) = 'AUTO' AND transaction_type IN ('WITHDRAWAL', 'CAPITAL_WITHDRAWAL', 'ADJUSTMENT_DECREASE', 'CAPITAL_EXIT') THEN -amount 
          ELSE 0 END), 0) AS auto_capital
      FROM partner_capital_transactions;
    `);
    capitalData = {
      totalCapital: parseFloat(capRes.rows[0]?.total_capital || 0),
      dailyCapital: parseFloat(capRes.rows[0]?.daily_capital || 0),
      autoCapital: parseFloat(capRes.rows[0]?.auto_capital || 0),
    };
  } catch (err) {
    console.error("Error in getCapitalBreakdown (capitalData):", err);
  }

  // Portfolio aggregates across Daily and Auto
  let portfolioData = {
    grossGiven: 0,
    interest: 0,
    disbursed: 0,
    collected: 0,
    remaining: 0,
    totalCustomers: 0,
    daily: { gross: 0, interest: 0, disbursed: 0, collected: 0, remaining: 0, customers: 0 },
    auto: { gross: 0, interest: 0, disbursed: 0, collected: 0, remaining: 0, customers: 0 }
  };

  try {
    const dfRes = await client.query(`
      SELECT
        COALESCE(SUM(gross_finance_amount), 0) AS gross,
        COALESCE(SUM(initial_deduction), 0) AS interest,
        COALESCE(SUM(gross_finance_amount - initial_deduction), 0) AS disbursed,
        COALESCE(SUM(agreed_total_payable), 0) AS payable,
        COUNT(*) AS customers
      FROM daily_finance_accounts
      WHERE status <> 'CANCELLED';
    `);
    const dfCollRes = await client.query(`
      SELECT
        COALESCE(SUM(amount), 0) AS collected,
        COALESCE(SUM(COALESCE(fine_amount, 0)), 0) AS fine_collected
      FROM daily_finance_payments
      WHERE status <> 'VOID';
    `);

    const autoRes = await client.query(`
      SELECT
        (SELECT COALESCE(SUM(loan_amount), 0) FROM autofinance_loans WHERE status <> 'CANCELLED') AS disbursed,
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
        ), 0) FROM autofinance_loans WHERE status <> 'CANCELLED') AS fees_deducted,
        (SELECT COALESCE(SUM(s.total_emi), 0) FROM autofinance_emi_schedules s JOIN autofinance_loans l ON s.loan_id = l.id WHERE l.status <> 'CANCELLED') AS contractual_gross,
        (SELECT COALESCE(SUM(s.interest_component), 0) FROM autofinance_emi_schedules s JOIN autofinance_loans l ON s.loan_id = l.id WHERE l.status <> 'CANCELLED') AS contractual_interest,
        (SELECT COALESCE(SUM(s.total_emi), 0) FROM autofinance_emi_schedules s JOIN autofinance_loans l ON s.loan_id = l.id WHERE l.status = 'ACTIVE') AS active_gross,
        (SELECT COUNT(*) FROM autofinance_loans WHERE status <> 'CANCELLED') AS customers;
    `);
    const autoCollRes = await client.query(`
      SELECT
        COALESCE(SUM(amount_paid), 0) AS collected,
        COALESCE(SUM(COALESCE(fine_amount, 0)), 0) AS fine_collected,
        COALESCE(SUM(CASE WHEN l.status = 'ACTIVE' THEN p.amount_paid ELSE 0 END), 0) AS active_collected
      FROM autofinance_payments p
      JOIN autofinance_loans l ON p.loan_id = l.id;
    `);

    const dfGross = parseFloat(dfRes.rows[0]?.gross || 0);
    const dfInterest = parseFloat(dfRes.rows[0]?.interest || 0);
    const dfDisbursed = parseFloat(dfRes.rows[0]?.disbursed || 0);
    const dfPayable = parseFloat(dfRes.rows[0]?.payable || dfGross);
    const dfCollected = parseFloat(dfCollRes.rows[0]?.collected || 0);
    const dfFine = parseFloat(dfCollRes.rows[0]?.fine_collected || 0);
    const dfRemaining = Math.max(0, dfPayable - dfCollected);
    const dfCust = parseInt(dfRes.rows[0]?.customers || 0, 10);

    const autoDisbursed = parseFloat(autoRes.rows[0]?.disbursed || 0);
    const autoFeesDeducted = parseFloat(autoRes.rows[0]?.fees_deducted || 0);
    const autoGross = parseFloat(autoRes.rows[0]?.contractual_gross || autoDisbursed);
    const autoInterest = parseFloat(autoRes.rows[0]?.contractual_interest || (autoGross - autoDisbursed));
    const autoActiveGross = parseFloat(autoRes.rows[0]?.active_gross || 0);
    const autoCollected = parseFloat(autoCollRes.rows[0]?.collected || 0);
    const autoFine = parseFloat(autoCollRes.rows[0]?.fine_collected || 0);
    const autoActiveCollected = parseFloat(autoCollRes.rows[0]?.active_collected || 0);
    const autoRemaining = Math.max(0, autoActiveGross - autoActiveCollected);
    const autoCust = parseInt(autoRes.rows[0]?.customers || 0, 10);

    portfolioData = {
      grossGiven: dfGross + autoGross,
      interest: dfInterest + autoInterest,
      disbursed: dfDisbursed + autoDisbursed,
      collected: dfCollected + autoCollected,
      remaining: dfRemaining + autoRemaining,
      totalCustomers: dfCust + autoCust,
      daily: { gross: dfGross, interest: dfInterest, disbursed: dfDisbursed, collected: dfCollected, fineCollected: dfFine, remaining: dfRemaining, customers: dfCust },
      auto: { gross: autoGross, interest: autoInterest, disbursed: autoDisbursed, feesDeducted: autoFeesDeducted, collected: autoCollected, fineCollected: autoFine, remaining: autoRemaining, customers: autoCust }
    };
  } catch (err) {
    console.error("Error in getCapitalBreakdown (portfolioData):", err);
  }

  let expensesData = { totalExpenses: 0, autoExpenses: 0, dailyExpenses: 0, generalExpenses: 0 };
  try {
    const expRes = await client.query(`
      SELECT 
        COALESCE(SUM(amount), 0) AS total_expenses,
        COALESCE(SUM(CASE WHEN category = 'AUTO' THEN amount ELSE 0 END), 0) AS auto_expenses,
        COALESCE(SUM(CASE WHEN category = 'DAILY' THEN amount ELSE 0 END), 0) AS daily_expenses,
        COALESCE(SUM(CASE WHEN category = 'GENERAL' THEN amount ELSE 0 END), 0) AS general_expenses
      FROM expenses;
    `);
    expensesData = {
      totalExpenses: parseFloat(expRes.rows[0].total_expenses || 0),
      autoExpenses: parseFloat(expRes.rows[0].auto_expenses || 0),
      dailyExpenses: parseFloat(expRes.rows[0].daily_expenses || 0),
      generalExpenses: parseFloat(expRes.rows[0].general_expenses || 0)
    };
  } catch (e) {
    // Table not created yet
  }

  // Calculate Company Revenue from operations (Auto Finance interest + Daily Finance deductions/interest)
  let autoRevenue = 0;
  try {
    const autoRes = await client.query(`SELECT COALESCE(SUM(interest_paid), 0) AS interest FROM autofinance_payments;`);
    autoRevenue = parseFloat(autoRes.rows[0].interest || 0);
    if (autoRevenue === 0) {
      const ledgerAuto = await client.query(`SELECT COALESCE(SUM(amount), 0) AS interest FROM global_cash_ledger WHERE type = 'AUTO_LOAN_REPAYMENT_INTEREST';`);
      autoRevenue = parseFloat(ledgerAuto.rows[0].interest || 0);
    }
  } catch (e) {
    autoRevenue = 0;
  }

  let dailyRevenue = 0;
  try {
    const dailyRes = await client.query(`SELECT COALESCE(SUM(initial_deduction), 0) AS deduction FROM daily_finance_accounts;`);
    dailyRevenue = parseFloat(dailyRes.rows[0].deduction || 0);
    if (dailyRevenue === 0) {
      const ledgerDaily = await client.query(`SELECT COALESCE(SUM(amount), 0) AS deduction FROM global_cash_ledger WHERE type = 'DAILY_LOAN_INTEREST_DEDUCTION';`);
      dailyRevenue = parseFloat(ledgerDaily.rows[0].deduction || 0);
    }
  } catch (e) {
    dailyRevenue = 0;
  }

  const totalRevenue = autoRevenue + dailyRevenue;
  const netProfit = totalRevenue - expensesData.totalExpenses;

  const grossCapital = parseFloat(ledgerRes.rows[0].gross_capital || 0);

  // Exact Dynamic Kai Iruppu: Capital + Collections + Fines - (Disbursed + Expenses)
  const totalCapital = capitalData.totalCapital;
  const totalCollections = portfolioData.collected;
  const totalDisbursed = portfolioData.disbursed;
  const totalExpenses = expensesData.totalExpenses;
  const dfFine = parseFloat(portfolioData.daily?.fineCollected || 0);
  const autoFine = parseFloat(portfolioData.auto?.fineCollected || 0);

  const dailyKaiIruppu = (capitalData.dailyCapital + portfolioData.daily.collected + dfFine) - (portfolioData.daily.disbursed + expensesData.dailyExpenses);
  const autoFeesDeducted = parseFloat(portfolioData.auto?.feesDeducted || 0);
  const autoNetDisbursed = Math.max(0, portfolioData.auto.disbursed - autoFeesDeducted);
  const autoKaiIruppu = (capitalData.autoCapital + portfolioData.auto.collected + autoFine) - (autoNetDisbursed + expensesData.autoExpenses);
  const availableCapital = dailyKaiIruppu + autoKaiIruppu;

  return {
    grossCapital,
    totalCredits: parseFloat(ledgerRes.rows[0].total_credits || 0),
    totalDebits: parseFloat(ledgerRes.rows[0].total_debits || 0),
    capital: {
      ...capitalData,
      dailyKaiIruppu,
      autoKaiIruppu,
    },
    expenses: expensesData,
    portfolio: portfolioData,
    revenue: {
      totalRevenue,
      autoRevenue,
      dailyRevenue,
    },
    netProfit,
    availableCapital,
  };
}

export async function calculatePeriodFinancials(client, periodStart, periodEnd) {
  let autoRevenue = 0;
  try {
    const autoRes = await client.query(`
      SELECT COALESCE(SUM(interest_paid), 0) AS interest
      FROM autofinance_payments
      WHERE payment_date >= $1 AND payment_date <= $2;
    `, [periodStart, periodEnd]);
    autoRevenue = parseFloat(autoRes.rows[0].interest || 0);
    if (autoRevenue === 0) {
      const ledgerAuto = await client.query(`
        SELECT COALESCE(SUM(amount), 0) AS interest
        FROM global_cash_ledger
        WHERE type = 'AUTO_LOAN_REPAYMENT_INTEREST'
          AND effective_date >= $1 AND effective_date <= $2;
      `, [periodStart, periodEnd]);
      autoRevenue = parseFloat(ledgerAuto.rows[0].interest || 0);
    }
  } catch (e) {
    autoRevenue = 0;
  }

  let dailyRevenue = 0;
  try {
    const dailyRes = await client.query(`
      SELECT COALESCE(SUM(initial_deduction), 0) AS deduction
      FROM daily_finance_accounts
      WHERE finance_date >= $1 AND finance_date <= $2;
    `, [periodStart, periodEnd]);
    dailyRevenue = parseFloat(dailyRes.rows[0].deduction || 0);
    if (dailyRevenue === 0) {
      const ledgerDaily = await client.query(`
        SELECT COALESCE(SUM(amount), 0) AS deduction
        FROM global_cash_ledger
        WHERE type = 'DAILY_LOAN_INTEREST_DEDUCTION'
          AND effective_date >= $1 AND effective_date <= $2;
      `, [periodStart, periodEnd]);
      dailyRevenue = parseFloat(ledgerDaily.rows[0].deduction || 0);
    }
  } catch (e) {
    dailyRevenue = 0;
  }

  let periodExpenses = 0;
  try {
    const expRes = await client.query(`
      SELECT COALESCE(SUM(amount), 0) AS expenses
      FROM expenses
      WHERE expense_date >= $1 AND expense_date <= $2;
    `, [periodStart, periodEnd]);
    periodExpenses = parseFloat(expRes.rows[0].expenses || 0);
  } catch (e) {
    periodExpenses = 0;
  }

  const totalRevenue = autoRevenue + dailyRevenue;
  const netProfit = totalRevenue - periodExpenses;
  const suggestedDistributableProfit = Math.max(0, netProfit);

  return {
    periodStart,
    periodEnd,
    autoRevenue,
    dailyRevenue,
    totalRevenue,
    expenses: periodExpenses,
    netProfit,
    suggestedDistributableProfit,
  };
}

export async function createLedgerEntry(client, data) {
  const {
    effectiveDate,
    type,
    amount,
    direction,
    sourceModule,
    referenceType,
    referenceId,
    notes
  } = data;

  if (amount <= 0) {
    throw new Error('Ledger entry amount must be greater than 0');
  }

  const query = `
    INSERT INTO global_cash_ledger (
      effective_date, type, amount, direction, source_module, reference_type, reference_id, notes
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    RETURNING *;
  `;

  const values = [
    effectiveDate || new Date().toISOString().slice(0, 10),
    type,
    amount,
    direction,
    sourceModule,
    referenceType || null,
    referenceId || null,
    notes || null
  ];

  const res = await client.query(query, values);
  return res.rows[0];
}

export async function validateAndDisburseFunds(client, data) {
  const { module, amount, effectiveDate, referenceType, referenceId, notes } = data;

  if (amount <= 0) {
    throw new Error('Disbursement amount must be greater than 0');
  }

  // Calculate Available Capital
  const availableCapital = await getAvailableCapital(client);

  if (amount > availableCapital) {
    throw new Error(`Insufficient Funds in Global Cash. Available: ₹${Number(availableCapital).toLocaleString('en-IN')}, Requested: ₹${Number(amount).toLocaleString('en-IN')}`);
  }

  // Create Disbursement Ledger Entry
  const ledgerType = module === 'AUTO' ? 'AUTO_LOAN_DISBURSEMENT' : 'DAILY_LOAN_DISBURSEMENT';

  return await createLedgerEntry(client, {
    effectiveDate: effectiveDate || new Date().toISOString().slice(0, 10),
    type: ledgerType,
    amount: amount,
    direction: 'DEBIT',
    sourceModule: module,
    referenceType: referenceType,
    referenceId: referenceId,
    notes: notes
  });
}

export async function getTransactionDetails(client, ledgerId) {
  const ledgerRes = await client.query('SELECT * FROM global_cash_ledger WHERE id = $1', [ledgerId]);
  if (!ledgerRes.rows.length) {
    throw new Error('Ledger transaction not found');
  }
  const tx = ledgerRes.rows[0];

  const result = {
    transaction: tx,
    module: tx.source_module,
    direction: tx.direction,
    amount: tx.amount,
    type: tx.type,
    effectiveDate: tx.effective_date,
    transactionDate: tx.transaction_date,
    notes: tx.notes,
    referenceType: tx.reference_type,
    referenceId: tx.reference_id,
    customer: null,
    loan: null,
    vehicle: null,
    payment: null,
    partner: null,
    expense: null,
  };

  // 1. AUTO FINANCE
  if (tx.source_module === 'AUTO') {
    let loanId = tx.reference_id;

    if (tx.reference_type === 'AUTO_PAYMENT') {
      const pRes = await client.query('SELECT * FROM autofinance_payments WHERE id = $1', [tx.reference_id]);
      if (pRes.rows.length) {
        result.payment = pRes.rows[0];
        loanId = pRes.rows[0].loan_id;
      }
    }

    if (loanId) {
      const loanRes = await client.query(`
        SELECT l.*, lt.name AS scheme_name,
               c.first_name, c.last_name, c.phone, c.customer_code, c.city, c.address,
               v.make, v.model, v.registration_number, v.vehicle_type, v.chassis_number, v.engine_number
        FROM autofinance_loans l
        LEFT JOIN autofinance_customers c ON l.customer_id = c.id
        LEFT JOIN autofinance_vehicles v ON l.id = v.loan_id
        LEFT JOIN autofinance_loan_types lt ON l.loan_type_id = lt.id
        WHERE l.id = $1;
      `, [loanId]);

      if (loanRes.rows.length) {
        const l = loanRes.rows[0];
        result.customer = {
          name: `${l.first_name || ''} ${l.last_name || ''}`.trim() || 'Auto Customer',
          phone: l.phone,
          customerCode: l.customer_code,
          city: l.city,
          address: l.address,
        };
        result.vehicle = {
          make: l.make,
          model: l.model,
          regNo: l.registration_number,
          vehicleType: l.vehicle_type,
          chassisNo: l.chassis_number,
          engineNo: l.engine_number,
        };
        result.loan = {
          id: l.id,
          schemeName: l.scheme_name || 'Standard Vehicle Loan',
          loanAmount: l.loan_amount,
          interestRate: l.interest_rate,
          tenureMonths: l.tenure_months,
          interestType: l.interest_type || 'FLAT',
          status: l.status,
          startDate: l.start_date,
          endDate: l.end_date,
          feesDetails: l.fees_details,
        };
      }
    }
  }

  // 2. DAILY FINANCE
  else if (tx.source_module === 'DAILY') {
    let financeId = tx.reference_id;

    if (tx.reference_type === 'DAILY_PAYMENT') {
      const dpRes = await client.query('SELECT * FROM daily_finance_payments WHERE payment_id = $1', [tx.reference_id]);
      if (dpRes.rows.length) {
        result.payment = dpRes.rows[0];
        financeId = dpRes.rows[0].finance_id;
      }
    }

    if (financeId) {
      const dRes = await client.query(`
        SELECT a.*, c.customer_name, c.mobile_number, c.address, c.reference
        FROM daily_finance_accounts a
        LEFT JOIN daily_finance_customers c ON a.customer_id = c.customer_id
        WHERE a.finance_id = $1;
      `, [financeId]);

      if (dRes.rows.length) {
        const d = dRes.rows[0];
        result.customer = {
          name: d.customer_name || 'Daily Customer',
          phone: d.mobile_number,
          address: d.address,
          reference: d.reference,
        };
        result.loan = {
          financeId: d.finance_id,
          financeDate: d.finance_date,
          grossAmount: d.gross_finance_amount,
          initialDeduction: d.initial_deduction,
          netDisbursement: d.net_disbursement,
          agreedPayable: d.agreed_total_payable,
          dailyDue: d.daily_agreed_due,
          expectedDays: d.expected_collection_days,
          expectedCompletionDate: d.expected_completion_date,
          status: d.status,
        };
      }
    }
  }

  // 3. GLOBAL CAPITAL PARTNERS
  else if (tx.source_module === 'GLOBAL') {
    if (tx.reference_type === 'CAPITAL_TRANSACTION') {
      const pRes = await client.query(`
        SELECT t.*, p.name as partner_name, p.status as partner_status
        FROM partner_capital_transactions t
        JOIN global_partners p ON t.partner_id = p.id
        WHERE t.id = $1;
      `, [tx.reference_id]);
      if (pRes.rows.length) {
        result.partner = pRes.rows[0];
      }
    } else if (tx.reference_type === 'PARTNER') {
      const gpRes = await client.query('SELECT * FROM global_partners WHERE id = $1', [tx.reference_id]);
      if (gpRes.rows.length) {
        result.partner = gpRes.rows[0];
      }
    }
  }

  // 4. EXPENSE REFERENCE
  if (tx.reference_type === 'EXPENSE' || tx.type === 'BUSINESS_EXPENSE') {
    if (tx.reference_id) {
      const eRes = await client.query('SELECT * FROM expenses WHERE id = $1', [tx.reference_id]);
      if (eRes.rows.length) {
        result.expense = eRes.rows[0];
      }
    }
  }

  return result;
}
