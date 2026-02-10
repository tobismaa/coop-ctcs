const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const bcrypt = require('bcrypt');
const app = express();
const nodemailer = require('nodemailer');
const xlsx = require('xlsx');
const multer = require('multer');
const path = require('path');
let data;
const originalData = data;

app.use(cors());
app.use(express.json());
app.use(express.static('public'));

const upload = multer({ storage: multer.memoryStorage() });

const pool = new Pool({
  connectionString: 'postgresql://postgres:BeKKuqZJaByNyhFEKDgEKrqIypFYCjkz@centerbeam.proxy.rlwy.net:24798/railway'
});

const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER || 'your-email@gmail.com',
    pass: process.env.EMAIL_PASS || 'your-password'
  }
});

async function initializeDatabase() {
  try {
    const columns = [
      { name: 'contribution_setup_complete', type: 'BOOLEAN DEFAULT FALSE' },
      { name: 'monthly_contribution', type: 'DECIMAL(12,2) DEFAULT 0' },
      { name: 'next_contribution_date', type: 'DATE' },
      { name: 'account_balance', type: 'DECIMAL(12,2) DEFAULT 0' },
      { name: 'full_name', type: 'VARCHAR(255)' }
    ];

    for (const column of columns) {
      try {
        await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS ${column.name} ${column.type}`);
      } catch (error) {}
    }

    await pool.query(`UPDATE users SET full_name = first_name || ' ' || last_name WHERE full_name IS NULL OR full_name = ''`);

    const tables = ['contributions', 'loans', 'withdrawals'];
    for (const table of tables) {
      await pool.query(`UPDATE ${table} SET status = 'pending' WHERE status IS NULL`);
    }

    console.log('✅ Database schema verified and updated');
  } catch (error) {
    console.error('Database initialization error:', error);
  }
}

initializeDatabase();

async function sendEmail(to, subject, text, html = '') {
  try {
    const mailOptions = {
      from: process.env.EMAIL_USER || 'noreply@ctcs.com',
      to,
      subject: `CTCS Cooperative - ${subject}`,
      text,
      html: html || `<p>${text}</p>`
    };

    if (process.env.EMAIL_USER) {
      await transporter.sendMail(mailOptions);
    } else {
      console.log(`📧 Simulated email to ${to}: ${subject}`);
    }
  } catch (error) {
    console.error('Error sending email:', error);
  }
}

async function createNotification(userId, type, title, message) {
  await pool.query(`INSERT INTO notifications (user_id, type, title, message) VALUES ($1, $2, $3, $4)`, [userId, type, title, message]);
}

async function createTransaction(userId, type, amount, narration, referenceId = null) {
  const balanceRes = await pool.query('SELECT account_balance FROM users WHERE id = $1', [userId]);
  const balanceBefore = parseFloat(balanceRes.rows[0]?.account_balance) || 0;
  const balanceAfter = balanceBefore + parseFloat(amount);

  const txRes = await pool.query(`INSERT INTO transactions (user_id, type, amount, balance_before, balance_after, narration, reference_id) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, created_at`, [userId, type, amount, balanceBefore, balanceAfter, narration, referenceId]);

  await pool.query('UPDATE users SET account_balance = $1 WHERE id = $2', [balanceAfter, userId]);

  const userRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
  const user = userRes.rows[0];

  if (user) {
    const emailText = `Transaction: ${narration}\nAmount: ₦${amount}\nNew Balance: ₦${balanceAfter}`;
    await sendEmail(user.email, `Transaction: ${narration}`, emailText);
  }

  return { balanceBefore, balanceAfter, transaction: txRes.rows[0] };
}

app.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    console.log(`🔐 Login attempt with username: ${username}`);

    const result = await pool.query('SELECT * FROM users WHERE username = $1', [username]);

    if (result.rows.length === 0) {
      console.log(`❌ User not found: ${username}`);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const user = result.rows[0];
    const validPassword = await bcrypt.compare(password, user.password);

    if (!validPassword) {
      console.log(`❌ Invalid password for: ${username}`);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const { password: _, ...userData } = user;

    console.log(`✅ User authenticated: ${username}, is_active: ${user.is_active}, is_admin: ${user.is_admin}`);

    if (!user.is_active) {
      console.log(`⏳ User ${username} is inactive (pending approval)`);
      return res.json({
        success: false,
        message: 'Account pending approval',
        user: userData,
        isFirstLogin: false
      });
    }

    let isFirstLogin = false;
    if (user.is_active && !user.is_admin && !user.contribution_setup_complete) {
      isFirstLogin = true;
      console.log(`🎯 First login detected for: ${username}`);
    }

    res.json({
      success: true,
      userType: user.is_admin ? 'admin' : 'member',
      user: userData,
      isFirstLogin: isFirstLogin
    });

  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/signup', async (req, res) => {
  try {
    const { username, first_name, last_name, email, phone, cmbank_account, password } = req.body;
    console.log(`📝 New signup: ${username}`);

    if (!username || !first_name || !last_name || !phone || !cmbank_account || !password) {
      return res.status(400).json({ error: 'All required fields must be filled' });
    }

    if (!/^\d{10}$/.test(cmbank_account)) {
      return res.status(400).json({ error: 'CMBank account must be exactly 10 digits' });
    }

    if (!/^[a-zA-Z0-9_-]{3,30}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3-30 characters and can only contain letters, numbers, underscores, and hyphens' });
    }

    const existingUsername = await pool.query('SELECT id FROM users WHERE username = $1', [username]);
    if (existingUsername.rows.length > 0) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    if (email) {
      const existingEmail = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
      if (existingEmail.rows.length > 0) {
        return res.status(400).json({ error: 'Email already registered' });
      }
    }

    const maxIdResult = await pool.query('SELECT MAX(id) as max_id FROM users');
    const maxId = maxIdResult.rows[0].max_id || 0;
    const nextMemberNumber = parseInt(maxId) + 1;

    let member_id = `CTCS-${nextMemberNumber}`;
    let memberIdExists = true;
    let attempt = 0;

    while (memberIdExists && attempt < 100) {
      const existingMemberId = await pool.query('SELECT id FROM users WHERE member_id = $1', [member_id]);
      if (existingMemberId.rows.length === 0) {
        memberIdExists = false;
      } else {
        attempt++;
        member_id = `CTCS-${nextMemberNumber + attempt}`;
      }
    }

    if (memberIdExists) {
      return res.status(500).json({ error: 'Could not generate unique member ID. Please try again.' });
    }

    const saltRounds = 10;
    const hashedPassword = await bcrypt.hash(password, saltRounds);
    const full_name = `${first_name} ${last_name}`;

    const result = await pool.query(`INSERT INTO users (username, first_name, last_name, full_name, email, phone, cmbank_account, member_id, password, is_active, contribution_setup_complete) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, username, first_name, last_name, full_name, email, phone, cmbank_account, member_id, is_admin, is_active, contribution_setup_complete`, [username, first_name, last_name, full_name, email || null, phone, cmbank_account, member_id, hashedPassword, false, false]);

    const newUser = result.rows[0];
    console.log(`✅ User created: ${username}, Member ID: ${member_id}, is_active: ${newUser.is_active}`);

    const admins = await pool.query('SELECT id, email, full_name FROM users WHERE is_admin = true');
    const signupText = `New member signup:\nUsername: ${username}\nName: ${full_name}\nMember ID: ${member_id}\nPhone: ${phone}`;

    admins.rows.forEach(async admin => {
      await createNotification(admin.id, 'info', 'New Member Signup', `${full_name} (${username}) has signed up and is pending approval.`);
      await sendEmail(admin.email, 'New Member Signup Requires Approval', signupText);
    });

    res.json({
      success: true,
      message: 'Account created! Please wait for admin approval.',
      member_id: member_id,
      user: newUser
    });

  } catch (err) {
    console.error('Signup error:', err);
    if (err.code === '23505' && err.constraint === 'users_member_id_key') {
      return res.status(400).json({ error: 'Member ID already exists. Please try signing up again.' });
    }
    res.status(400).json({ error: err.message });
  }
});

app.get('/transactions/statement', async (req, res) => {
  try {
    const { userId, startDate, endDate, type, page = 1, limit = 10 } = req.query;
    if (!userId) return res.status(400).json({ error: 'User ID is required' });

    const offset = (parseInt(page) - 1) * parseInt(limit);
    let conditions = ['t.user_id = $1'];
    let params = [userId];
    let paramCount = 2;

    if (startDate) {
      conditions.push(`DATE(t.created_at) >= $${paramCount}`);
      params.push(startDate);
      paramCount++;
    }
    if (endDate) {
      conditions.push(`DATE(t.created_at) <= $${paramCount}`);
      params.push(endDate);
      paramCount++;
    }
    if (type && type !== 'all') {
      conditions.push(`t.type = $${paramCount}`);
      params.push(type);
      paramCount++;
    }

    const whereClause = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

    // SIMPLIFIED: Get opening balance (balance before start date)
    let openingBalance = 0;
    if (startDate) {
      const openingRes = await pool.query(
        `SELECT balance_after 
         FROM transactions 
         WHERE user_id = $1 AND DATE(created_at) < $2 
         ORDER BY created_at DESC LIMIT 1`,
        [userId, startDate]
      );
      openingBalance = openingRes.rows.length > 0 ? parseFloat(openingRes.rows[0].balance_after) : 0;
    } else {
      // If no start date, opening balance is 0
      openingBalance = 0;
    }

    // Count total transactions
    const countQuery = `SELECT COUNT(*) as total FROM transactions t ${whereClause}`;
    const countResult = await pool.query(countQuery, params);
    const totalCount = parseInt(countResult.rows[0].total);
    const totalPages = Math.ceil(totalCount / limit);

    // Get transactions
    const transactionsQuery = `SELECT t.id, t.type, t.amount, t.narration, t.reference_id as reference, t.balance_before, t.balance_after, t.created_at FROM transactions t ${whereClause} ORDER BY t.created_at DESC LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
    const transactionsParams = [...params, parseInt(limit), offset];
    const transactionsResult = await pool.query(transactionsQuery, transactionsParams);

    // Calculate summary
    const summaryQuery = `SELECT 
      COALESCE(SUM(CASE WHEN amount >= 0 THEN amount ELSE 0 END), 0) as total_credits, 
      COALESCE(SUM(CASE WHEN amount < 0 THEN ABS(amount) ELSE 0 END), 0) as total_debits,
      COUNT(CASE WHEN amount >= 0 THEN 1 END) as credit_count,
      COUNT(CASE WHEN amount < 0 THEN 1 END) as debit_count 
      FROM transactions t ${whereClause}`;

    const summaryResult = await pool.query(summaryQuery, params);
    const summary = summaryResult.rows[0];

    const closingBalance = openingBalance + (parseFloat(summary.total_credits) - parseFloat(summary.total_debits));

    res.json({
      success: true,
      transactions: transactionsResult.rows,
      summary: {
        opening_balance: openingBalance,
        total_credits: parseFloat(summary.total_credits) || 0,
        total_debits: parseFloat(summary.total_debits) || 0,
        credit_count: parseInt(summary.credit_count) || 0,
        debit_count: parseInt(summary.debit_count) || 0,
        closing_balance: closingBalance,
        total_transactions: totalCount
      },
      pagination: {
        currentPage: parseInt(page),
        totalPages: totalPages,
        totalItems: totalCount,
        itemsPerPage: parseInt(limit)
      }
    });

  } catch (err) {
    console.error('Statement error:', err);
    res.status(500).json({
      error: err.message,
      details: 'Database query failed'
    });
  }
});

app.get('/member/profile', async (req, res) => {
  try {
    const { userId } = req.query;
    if (!userId) return res.status(400).json({ error: 'User ID is required' });

    const result = await pool.query(`SELECT id, full_name, email, phone, member_id, account_balance, monthly_contribution, is_active, contribution_setup_complete, created_at FROM users WHERE id = $1`, [userId]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    console.error('Profile error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/contributions/status/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const userRes = await pool.query('SELECT monthly_contribution, contribution_setup_complete FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = userRes.rows[0];
    const pendingRes = await pool.query(`SELECT * FROM contributions WHERE user_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1`, [userId]);
    const historyRes = await pool.query(`SELECT * FROM contributions WHERE user_id = $1 ORDER BY created_at DESC`, [userId]);

    res.json({
      success: true,
      currentAmount: user.monthly_contribution || 0,
      isSetupComplete: user.contribution_setup_complete || false,
      pendingRequest: pendingRes.rows[0] || null,
      history: historyRes.rows || []
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/contributions/set-initial', async (req, res) => {
  try {
    const { userId, amount, reason } = req.body;
    if (!amount || amount < 1000) return res.status(400).json({ success: false, error: 'Minimum contribution amount is ₦1,000' });

    const userRes = await pool.query('SELECT contribution_setup_complete FROM users WHERE id = $1', [userId]);
    if (userRes.rows[0]?.contribution_setup_complete) return res.status(400).json({ success: false, error: 'Contribution already set up. Use update endpoint instead.' });

    const result = await pool.query(`INSERT INTO contributions (user_id, amount, status, is_initial, reason) VALUES ($1, $2, $3, $4, $5) RETURNING *`, [userId, amount, 'pending', true, reason || 'Initial contribution setup']);
    const contribution = result.rows[0];

    const userInfoRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    const user = userInfoRes.rows[0];

    const admins = await pool.query('SELECT email, full_name FROM users WHERE is_admin = true');
    admins.rows.forEach(async admin => {
      await createNotification(admin.id, 'info', 'New Contribution Setup Request', `${user.full_name} has requested initial contribution of ₦${amount}.`);
    });

    await createNotification(userId, 'info', 'Contribution Request Submitted', `Your initial contribution of ₦${amount} has been submitted for admin approval.`);

    res.json({
      success: true,
      message: 'Contribution request submitted for admin approval',
      contribution: contribution
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/contributions/update', async (req, res) => {
  try {
    const { userId, amount, reason } = req.body;
    if (!amount || amount < 1000) return res.status(400).json({ success: false, error: 'Minimum contribution amount is ₦1,000' });

    const userRes = await pool.query('SELECT monthly_contribution, email, full_name FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = userRes.rows[0];
    const currentAmount = user.monthly_contribution || 0;

    const result = await pool.query(`INSERT INTO contributions (user_id, amount, status, is_initial, reason) VALUES ($1, $2, $3, $4, $5) RETURNING *`, [userId, amount, 'pending', false, reason || `Update from ₦${currentAmount} to ₦${amount}`]);
    const contribution = result.rows[0];

    const admins = await pool.query('SELECT email, full_name FROM users WHERE is_admin = true');
    admins.rows.forEach(async admin => {
      await createNotification(admin.id, 'info', 'Contribution Update Request', `${user.full_name} wants to change contribution from ₦${currentAmount} to ₦${amount}.`);
    });

    await createNotification(userId, 'info', 'Contribution Update Submitted', `Your request to change contribution to ₦${amount} has been submitted for approval.`);

    res.json({
      success: true,
      message: 'Contribution update submitted for admin approval',
      contribution: contribution
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/member/balance', async (req, res) => {
  try {
    const { userId } = req.query;
    const result = await pool.query('SELECT account_balance, monthly_contribution, contribution_setup_complete FROM users WHERE id = $1', [userId]);

    res.json({
      success: true,
      balance: result.rows[0]?.account_balance || 0,
      monthlyContribution: result.rows[0]?.monthly_contribution || 0,
      isContributionSetup: result.rows[0]?.contribution_setup_complete || false
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/member/check-first-login', async (req, res) => {
  try {
    const { userId } = req.query;
    const result = await pool.query('SELECT is_active, is_admin, contribution_setup_complete FROM users WHERE id = $1', [userId]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];
    const needsContributionSetup = user.is_active && !user.is_admin && !user.contribution_setup_complete;

    res.json({ success: true, needsContributionSetup: needsContributionSetup });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/loans/apply', async (req, res) => {
  try {
    const { userId, amount, purpose, durationMonths } = req.body;
    const userCheck = await pool.query('SELECT contribution_setup_complete FROM users WHERE id = $1', [userId]);

    if (!userCheck.rows[0]?.contribution_setup_complete) {
      return res.status(400).json({ success: false, error: 'Please set up your monthly contribution before applying for a loan' });
    }

    const result = await pool.query(`INSERT INTO loans (user_id, amount, purpose, duration_months) VALUES ($1, $2, $3, $4) RETURNING *`, [userId, amount, purpose, durationMonths]);

    const userRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    const user = userRes.rows[0];

    const admins = await pool.query('SELECT email, full_name FROM users WHERE is_admin = true');
    admins.rows.forEach(async admin => {
      await createNotification(admin.id, 'info', 'New Loan Application', `${user.full_name} applied for ₦${amount} loan for ${purpose}.`);
    });

    await createNotification(userId, 'info', 'Loan Application Submitted', `Your loan application for ₦${amount} has been received and is under review.`);

    res.json({ success: true, loan: result.rows[0], message: 'Loan application submitted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/loans/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const result = await pool.query('SELECT * FROM loans WHERE user_id = $1 ORDER BY created_at DESC', [userId]);

    res.json({ success: true, loans: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/withdrawals/request', async (req, res) => {
  try {
    const { userId, amount, purpose, bankName, accountNumber, accountName } = req.body;
    const userCheck = await pool.query('SELECT contribution_setup_complete FROM users WHERE id = $1', [userId]);

    if (!userCheck.rows[0]?.contribution_setup_complete) {
      return res.status(400).json({ success: false, error: 'Please set up your monthly contribution before requesting withdrawals' });
    }

    const balanceRes = await pool.query('SELECT account_balance, email, full_name FROM users WHERE id = $1', [userId]);
    if (balanceRes.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = balanceRes.rows[0];
    const balance = parseFloat(user.account_balance) || 0;

    if (balance < amount) return res.status(400).json({ success: false, error: 'Insufficient balance' });

    const result = await pool.query(`INSERT INTO withdrawals (user_id, amount, purpose, bank_name, account_number, account_name) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`, [userId, amount, purpose, bankName, accountNumber, accountName]);

    const admins = await pool.query('SELECT email, full_name FROM users WHERE is_admin = true');
    admins.rows.forEach(async admin => {
      await createNotification(admin.id, 'info', 'New Withdrawal Request', `${user.full_name} requested ₦${amount} withdrawal.`);
    });

    await createNotification(userId, 'info', 'Withdrawal Request Submitted', `Your withdrawal request for ₦${amount} has been received and is under processing.`);

    res.json({ success: true, withdrawal: result.rows[0], message: 'Withdrawal request submitted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/transactions', async (req, res) => {
  try {
    const { userId } = req.query;
    const result = await pool.query('SELECT * FROM transactions WHERE user_id = $1 ORDER BY created_at DESC', [userId]);

    res.json({ success: true, transactions: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/notifications', async (req, res) => {
  try {
    const { userId } = req.query;
    const result = await pool.query('SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC', [userId]);

    res.json({ success: true, notifications: result.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/notifications/mark-read', async (req, res) => {
  try {
    const { notificationId } = req.body;
    await pool.query('UPDATE notifications SET is_read = true WHERE id = $1', [notificationId]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/notifications/mark-all-read', async (req, res) => {
  try {
    const { userId } = req.body;
    await pool.query('UPDATE notifications SET is_read = true WHERE user_id = $1', [userId]);

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/stats', async (req, res) => {
  try {
    const [totalMembers, pendingApprovals, pendingContributions, pendingLoans, pendingWithdrawals, totalBalance] = await Promise.all([
      pool.query('SELECT COUNT(*) FROM users WHERE is_admin = false'),
      pool.query('SELECT COUNT(*) FROM users WHERE is_active = false AND is_admin = false'),
      pool.query("SELECT COUNT(*) FROM contributions WHERE status = 'pending'"),
      pool.query("SELECT COUNT(*) FROM loans WHERE status = 'pending'"),
      pool.query("SELECT COUNT(*) FROM withdrawals WHERE status = 'pending'"),
      pool.query('SELECT COALESCE(SUM(account_balance), 0) FROM users')
    ]);

    res.json({
      success: true,
      totalMembers: parseInt(totalMembers.rows[0].count),
      pendingApprovals: parseInt(pendingApprovals.rows[0].count),
      pendingContributions: parseInt(pendingContributions.rows[0].count),
      pendingLoans: parseInt(pendingLoans.rows[0].count),
      pendingWithdrawals: parseInt(pendingWithdrawals.rows[0].count),
      totalBalance: parseFloat(totalBalance.rows[0].coalesce) || 0
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/pending-users', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, username, full_name, email, phone, member_id, created_at, contribution_setup_complete FROM users WHERE is_active = false AND is_admin = false ORDER BY created_at DESC`);

    res.json({ success: true, users: result.rows });
  } catch (err) {
    console.error('Pending users error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/approve-user', async (req, res) => {
  try {
    const { userId } = req.body;
    await pool.query('UPDATE users SET is_active = true WHERE id = $1', [userId]);

    const userRes = await pool.query('SELECT email, full_name FROM users WHERE id = $1', [userId]);
    const user = userRes.rows[0];

    if (user) {
      await createNotification(userId, 'success', 'Account Approved', 'Your account has been approved! You can now log in and set up your contribution.');
      await sendEmail(user.email, 'Account Approved', `Hello ${user.full_name},\n\nYour CTCS Cooperative account has been approved!\nYou can now log in and set up your monthly contribution.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'User approved successfully' });
  } catch (err) {
    console.error('Approve user error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/pending-contributions', async (req, res) => {
  try {
    const result = await pool.query(`SELECT c.*, u.full_name, u.email, u.phone, u.member_id FROM contributions c JOIN users u ON c.user_id = u.id WHERE c.status = 'pending' ORDER BY c.created_at DESC`);

    res.json({ success: true, contributions: result.rows });
  } catch (err) {
    console.error('Pending contributions error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/approve-contribution', async (req, res) => {
  try {
    const { contributionId, approvedBy } = req.body;
    const contributionRes = await pool.query(`SELECT c.*, u.email, u.full_name, u.monthly_contribution as current_amount FROM contributions c JOIN users u ON c.user_id = u.id WHERE c.id = $1`, [contributionId]);

    if (contributionRes.rows.length === 0) return res.status(404).json({ error: 'Contribution request not found' });

    const contribution = contributionRes.rows[0];
    await pool.query(`UPDATE contributions SET status = 'approved', approved_at = NOW(), approved_by = $1 WHERE id = $2`, [approvedBy, contributionId]);

    await pool.query(`UPDATE users SET monthly_contribution = $1, contribution_setup_complete = true, next_contribution_date = DATE_TRUNC('month', NOW()) + INTERVAL '1 month' WHERE id = $2`, [contribution.amount, contribution.user_id]);

    await createNotification(approvedBy, 'success', 'Contribution Approved', `You approved ${contribution.full_name}'s contribution of ₦${contribution.amount}.`);
    await createNotification(contribution.user_id, 'success', 'Contribution Approved', `Your ${contribution.is_initial ? 'initial ' : ''}contribution of ₦${contribution.amount} has been approved.`);

    if (contribution.email) {
      await sendEmail(contribution.email, 'Contribution Approved', `Hello ${contribution.full_name},\n\nYour ${contribution.is_initial ? 'initial ' : ''}contribution of ₦${contribution.amount} has been approved.\nYour monthly contribution is now set to ₦${contribution.amount}.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'Contribution approved successfully' });
  } catch (err) {
    console.error('Approve contribution error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/reject-contribution', async (req, res) => {
  try {
    const { contributionId, rejectedBy, rejectionReason } = req.body;
    const contributionRes = await pool.query(`SELECT c.*, u.email, u.full_name FROM contributions c JOIN users u ON c.user_id = u.id WHERE c.id = $1`, [contributionId]);

    if (contributionRes.rows.length === 0) return res.status(404).json({ error: 'Contribution request not found' });

    const contribution = contributionRes.rows[0];
    await pool.query(`UPDATE contributions SET status = 'rejected', approved_at = NOW(), approved_by = $1 WHERE id = $2`, [rejectedBy, contributionId]);

    await createNotification(contribution.user_id, 'warning', 'Contribution Rejected', `Your contribution request was rejected. Reason: ${rejectionReason || 'Not specified'}`);

    if (contribution.email) {
      await sendEmail(contribution.email, 'Contribution Request Rejected', `Hello ${contribution.full_name},\n\nYour contribution request was rejected.\nReason: ${rejectionReason || 'Not specified'}\n\nPlease contact admin for more information.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'Contribution rejected successfully' });
  } catch (err) {
    console.error('Reject contribution error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/pending-loans', async (req, res) => {
  try {
    const result = await pool.query(`SELECT l.*, u.full_name, u.email, u.phone, u.member_id FROM loans l JOIN users u ON l.user_id = u.id WHERE l.status = 'pending' ORDER BY l.created_at DESC`);

    res.json({ success: true, loans: result.rows });
  } catch (err) {
    console.error('Pending loans error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/pending-withdrawals', async (req, res) => {
  try {
    const result = await pool.query(`SELECT w.*, u.full_name, u.email, u.phone, u.member_id FROM withdrawals w JOIN users u ON w.user_id = u.id WHERE w.status = 'pending' ORDER BY w.created_at DESC`);

    res.json({ success: true, withdrawals: result.rows });
  } catch (err) {
    console.error('Pending withdrawals error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/approve-loan', async (req, res) => {
  try {
    const { loanId, adminId } = req.body;
    const loanRes = await pool.query(`SELECT l.*, u.email, u.full_name FROM loans l JOIN users u ON l.user_id = u.id WHERE l.id = $1`, [loanId]);

    if (loanRes.rows.length === 0) return res.status(404).json({ error: 'Loan not found' });

    const loan = loanRes.rows[0];
    await pool.query('UPDATE loans SET status = $1, approved_by = $2, approved_at = NOW() WHERE id = $3', ['approved', adminId, loanId]);

    await createTransaction(loan.user_id, 'loan_disbursement', loan.amount, `Loan Disbursement: ${loan.purpose}`, loanId);
    await pool.query('UPDATE loans SET status = $1, disbursed_at = NOW() WHERE id = $2', ['disbursed', loanId]);

    await createNotification(loan.user_id, 'success', 'Loan Disbursed', `Your loan of ₦${loan.amount} has been disbursed to your account.`);

    if (loan.email) {
      await sendEmail(loan.email, 'Loan Approved and Disbursed', `Hello ${loan.full_name},\n\nYour loan application has been approved and disbursed.\nAmount: ₦${loan.amount}\nPurpose: ${loan.purpose}\n\nThe amount has been credited to your account.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'Loan approved and disbursed' });
  } catch (err) {
    console.error('Approve loan error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/approve-withdrawal', async (req, res) => {
  try {
    const { withdrawalId, adminId } = req.body;
    const wdRes = await pool.query(`SELECT w.*, u.email, u.full_name FROM withdrawals w JOIN users u ON w.user_id = u.id WHERE w.id = $1`, [withdrawalId]);

    if (wdRes.rows.length === 0) return res.status(404).json({ error: 'Withdrawal not found' });

    const withdrawal = wdRes.rows[0];
    const userBalanceRes = await pool.query('SELECT account_balance FROM users WHERE id = $1', [withdrawal.user_id]);
    const userBalance = parseFloat(userBalanceRes.rows[0]?.account_balance) || 0;

    if (userBalance < withdrawal.amount) return res.status(400).json({ success: false, error: 'User has insufficient balance for this withdrawal' });

    await pool.query('UPDATE withdrawals SET status = $1, processed_by = $2, approved_at = NOW() WHERE id = $3', ['approved', adminId, withdrawalId]);

    await createTransaction(withdrawal.user_id, 'withdrawal', -withdrawal.amount, `Withdrawal: ${withdrawal.purpose}`, withdrawalId);
    await pool.query('UPDATE withdrawals SET status = $1, processed_at = NOW() WHERE id = $2', ['disbursed', withdrawalId]);

    await createNotification(withdrawal.user_id, 'success', 'Withdrawal Processed', `Your withdrawal of ₦${withdrawal.amount} has been processed and will be transferred to your bank account.`);

    if (withdrawal.email) {
      await sendEmail(withdrawal.email, 'Withdrawal Approved', `Hello ${withdrawal.full_name},\n\nYour withdrawal request has been approved and processed.\nAmount: ₦${withdrawal.amount}\nPurpose: ${withdrawal.purpose}\nBank: ${withdrawal.bank_name}\nAccount: ${withdrawal.account_number}\n\nThe amount will be transferred to your bank account within 24 hours.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'Withdrawal approved and processed' });
  } catch (err) {
    console.error('Approve withdrawal error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/all-users', async (req, res) => {
  try {
    const result = await pool.query(`SELECT id, username, full_name, email, phone, member_id, account_balance, monthly_contribution, is_admin, is_active, contribution_setup_complete, created_at FROM users WHERE is_admin = false ORDER BY created_at DESC`);

    res.json({ success: true, users: result.rows });
  } catch (err) {
    console.error('All users error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/export-contributions', async (req, res) => {
  try {
    const result = await pool.query(`SELECT u.full_name AS "Member Name", u.member_id AS "Member ID", u.email AS "Email", u.phone AS "Phone", u.monthly_contribution AS "Current Contribution", c.amount AS "Requested Amount", c.status AS "Status", c.is_initial AS "Is Initial", c.reason AS "Reason", c.created_at AS "Request Date", c.approved_at AS "Approved Date" FROM contributions c JOIN users u ON c.user_id = u.id ORDER BY c.created_at DESC`);

    const wb = xlsx.utils.book_new();
    const ws = xlsx.utils.json_to_sheet(result.rows);
    xlsx.utils.book_append_sheet(wb, ws, 'Contributions');
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename=ctcs-contributions.xlsx');
    res.send(buffer);
  } catch (err) {
    console.error('Export contributions error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/import-transactions', upload.single('file'), async (req, res) => {
  try {
    console.log('📥 Excel import started...');

    if (!req.file) {
      console.log('❌ No file uploaded');
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { narration, adminId } = req.body;
    console.log('📝 Narration:', narration, 'Admin ID:', adminId);

    if (!narration) {
      console.log('❌ Narration missing');
      return res.status(400).json({ error: 'Narration is required' });
    }

    // Read Excel file
    const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
    const worksheet = workbook.Sheets[workbook.SheetNames[0]];
    const data = xlsx.utils.sheet_to_json(worksheet);

    console.log(`📊 Found ${data.length} rows in Excel file`);

    const results = [];
    const errors = [];
    let processedCount = 0;

    // FIRST: Check what transaction types are allowed in your database
    console.log('🔍 Checking allowed transaction types...');
    try {
      const allowedTypesRes = await pool.query('SELECT DISTINCT type FROM transactions LIMIT 10');
      console.log('✅ Allowed transaction types found:', allowedTypesRes.rows.map(r => r.type));
    } catch (err) {
      console.log('⚠️ Could not check transaction types:', err.message);
    }

    // Process each row
    for (const row of data) {
      processedCount++;
      console.log(`\n🔄 Processing row ${processedCount}:`, JSON.stringify(row));

      try {
        // Get member_id from various possible column names
        const memberId = row['Member ID'] || row['Member_Id'] || row['member_id'] || row['MemberID'] || row['Member id'];
        const amount = parseFloat(row['Amount'] || row['amount'] || 0);
        const type = ((row['Type'] || row['type'] || 'credit') + '').toLowerCase().trim();

        console.log(`  Member ID: ${memberId}, Amount: ${amount}, Type: ${type}`);

        // Validate row
        if (!memberId || memberId === '') {
          errors.push(`Row ${processedCount}: ❌ Missing Member ID`);
          console.log(`  ❌ Missing Member ID - SKIPPING`);
          continue;
        }

        if (isNaN(amount) || amount <= 0) {
          errors.push(`Row ${processedCount}: ❌ Invalid amount (${row['Amount']})`);
          console.log(`  ❌ Invalid amount - SKIPPING`);
          continue;
        }

        if (!['credit', 'debit'].includes(type)) {
          errors.push(`Row ${processedCount}: ❌ Type must be 'credit' or 'debit', got '${type}'`);
          console.log(`  ❌ Invalid type - SKIPPING`);
          continue;
        }

        // Find user by member_id
        console.log(`  🔍 Looking for user with Member ID: ${memberId}`);
        const userRes = await pool.query(
          'SELECT id, full_name, email, account_balance, is_active FROM users WHERE member_id = $1',
          [memberId]
        );

        if (userRes.rows.length === 0) {
          errors.push(`Row ${processedCount}: ❌ User not found with Member ID: ${memberId}`);
          console.log(`  ❌ User not found - SKIPPING`);
          continue;
        }

        const user = userRes.rows[0];

        if (!user.is_active) {
          errors.push(`Row ${processedCount}: ❌ User ${memberId} is not active (Inactive Account)`);
          console.log(`  ❌ User not active - SKIPPING`);
          continue;
        }

        console.log(`  ✅ Found ACTIVE user: ${user.full_name} (ID: ${user.id})`);

        // Calculate transaction amount (negative for debit)
        const transactionAmount = type === 'debit' ? -Math.abs(amount) : Math.abs(amount);
        const transactionNarration = `${narration} (Bulk Import)`;

        console.log(`  💰 Transaction: ${transactionAmount}, Narration: ${transactionNarration}`);

        // Get current balance
        const balanceBefore = parseFloat(user.account_balance) || 0;
        const balanceAfter = balanceBefore + transactionAmount;

        console.log(`  📊 Balance: ${balanceBefore} → ${balanceAfter}`);

        // Check if debit exceeds balance
        if (transactionAmount < 0 && Math.abs(transactionAmount) > balanceBefore) {
          errors.push(`Row ${processedCount}: ❌ Insufficient balance for debit. Balance: ₦${balanceBefore}, Attempted: ₦${Math.abs(transactionAmount)}`);
          console.log(`  ❌ Insufficient balance - SKIPPING`);
          continue;
        }

        // FIX: Use 'deposit' for credit and 'withdrawal' for debit (common allowed types)
        const dbTransactionType = type === 'credit' ? 'deposit' : 'withdrawal';

        console.log(`  🗂️ Using database transaction type: ${dbTransactionType}`);

        // Create transaction record
        console.log(`  📝 Inserting transaction with type: ${dbTransactionType}`);
        const txRes = await pool.query(
          `INSERT INTO transactions (user_id, type, amount, balance_before, balance_after, narration, reference_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7) 
           RETURNING id, created_at`,
          [user.id, dbTransactionType, transactionAmount, balanceBefore, balanceAfter, transactionNarration, null]
        );

        console.log(`  ✅ Transaction inserted with ID: ${txRes.rows[0].id}`);

        // Update user balance
        await pool.query(
          'UPDATE users SET account_balance = $1 WHERE id = $2',
          [balanceAfter, user.id]
        );

        console.log(`  ✅ User balance updated to: ₦${balanceAfter}`);

        // Send email notification
        try {
          const emailText = `Bulk Import Transaction: ${transactionNarration}\nAmount: ₦${Math.abs(transactionAmount)} ${type === 'debit' ? 'debited from' : 'credited to'} your account\nNew Balance: ₦${balanceAfter}`;
          await sendEmail(user.email, `Bulk Import: ${transactionNarration}`, emailText);
          console.log(`  📧 Email sent to: ${user.email}`);
        } catch (emailError) {
          console.log(`  ⚠️ Email failed: ${emailError.message}`);
        }

        // Create notification
        await createNotification(
          user.id,
          'info',
          'Bulk Transaction Imported',
          `${transactionNarration}: ₦${Math.abs(transactionAmount)} ${type === 'debit' ? 'debited from' : 'credited to'} your account.`
        );

        results.push({
          row: processedCount,
          member: user.full_name,
          member_id: memberId,
          amount: transactionAmount,
          type: type,
          db_type: dbTransactionType,
          balance_before: balanceBefore,
          balance_after: balanceAfter,
          success: true
        });

        console.log(`  ✅✅ Row ${processedCount} processed SUCCESSFULLY`);

      } catch (rowError) {
        console.error(`  ❌❌ ERROR in row ${processedCount}:`, rowError.message);
        console.error(`  ❌❌ Full error:`, rowError);
        errors.push(`Row ${processedCount}: ${rowError.message}`);
      }
    }

    // Create admin notification
    if (adminId) {
      await createNotification(
        adminId,
        'info',
        'Bulk Transactions Imported',
        `Bulk import completed: ${results.length} successful, ${errors.length} failed.`
      );
    }

    console.log(`\n✅✅ IMPORT COMPLETED`);
    console.log(`✅ Successful: ${results.length} rows`);
    console.log(`❌ Failed: ${errors.length} rows`);
    console.log(`📊 Total processed: ${processedCount} rows`);

    res.json({
      success: true,
      message: `Bulk import completed: ${results.length} successful, ${errors.length} failed`,
      total_rows: data.length,
      processed: processedCount,
      successful: results.length,
      failed: errors.length,
      results: results,
      errors: errors,
      originalData: originalData
    });

  } catch (err) {
    console.error('❌❌❌ Excel import FATAL ERROR:', err);
    res.status(500).json({
      success: false,
      error: err.message,
      details: 'Check server console for detailed error'
    });
  }
});

app.get('/user/status', async (req, res) => {
  try {
    const { userId } = req.query;
    const result = await pool.query('SELECT id, username, full_name, email, is_admin, is_active, contribution_setup_complete FROM users WHERE id = $1', [userId]);

    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    res.json({ success: true, user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/make-admin', async (req, res) => {
  try {
    const { userId } = req.body;
    await pool.query('UPDATE users SET is_admin = true, is_active = true WHERE id = $1', [userId]);

    const userRes = await pool.query('SELECT full_name, email FROM users WHERE id = $1', [userId]);
    const user = userRes.rows[0];

    if (user) {
      await sendEmail(user.email, 'Administrator Access Granted', `Hello ${user.full_name},\n\nYou have been granted administrator access to the CTCS Cooperative system.\nYou can now access the admin dashboard.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'User promoted to administrator' });
  } catch (err) {
    console.error('Make admin error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/deactivate-user', async (req, res) => {
  try {
    const { userId } = req.body;
    await pool.query('UPDATE users SET is_active = false WHERE id = $1 AND is_admin = false', [userId]);

    const userRes = await pool.query('SELECT full_name, email FROM users WHERE id = $1', [userId]);
    const user = userRes.rows[0];

    if (user) {
      await createNotification(userId, 'warning', 'Account Deactivated', 'Your account has been deactivated by an administrator.');
      await sendEmail(user.email, 'Account Deactivated', `Hello ${user.full_name},\n\nYour CTCS Cooperative account has been deactivated by an administrator.\nPlease contact admin for more information.\n\nBest regards,\nCTCS Cooperative Team`);
    }

    res.json({ success: true, message: 'User deactivated' });
  } catch (err) {
    console.error('Deactivate user error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/admin/fix-users', async (req, res) => {
  try {
    const users = await pool.query("SELECT id, password FROM users WHERE password NOT LIKE '$2b$%'");

    for (const user of users.rows) {
      const hashedPassword = await bcrypt.hash(user.password, 10);
      await pool.query('UPDATE users SET password = $1 WHERE id = $2', [hashedPassword, user.id]);
    }

    console.log(`🔒 Hashed passwords for ${users.rows.length} users`);

    await pool.query(`UPDATE users SET is_active = false WHERE is_admin = false`);
    await pool.query(`UPDATE users SET is_active = true WHERE username = 'admin' OR email = 'admin@ctcs.com'`);

    const allUsers = await pool.query(`SELECT username, email, is_admin, is_active FROM users ORDER BY is_admin DESC, username`);

    res.json({
      success: true,
      message: 'Users fixed successfully - passwords hashed',
      users: allUsers.rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/forgot-password', async (req, res) => {
  try {
    const { username } = req.body;
    const result = await pool.query('SELECT id, email, full_name FROM users WHERE username = $1', [username]);

    if (result.rows.length === 0) {
      return res.json({ success: true, message: 'If an account exists with that username, a password reset email has been sent.' });
    }

    const user = result.rows[0];
    const resetToken = require('crypto').randomBytes(32).toString('hex');
    const resetTokenExpiry = new Date(Date.now() + 3600000);

    await pool.query('UPDATE users SET reset_token = $1, reset_token_expiry = $2 WHERE id = $3', [resetToken, resetTokenExpiry, user.id]);

    const resetLink = `http://localhost:3000/reset-password.html?token=${resetToken}`;
    const emailText = `Hello ${user.full_name},\n\nYou requested a password reset for your CTCS Cooperative account.\nClick the link below to reset your password:\n\n${resetLink}\n\nThis link will expire in 1 hour.\n\nIf you didn't request this, please ignore this email.\n\nBest regards,\nCTCS Cooperative Team`;

    await sendEmail(user.email, 'Password Reset Request', emailText);

    res.json({ success: true, message: 'Password reset email sent if account exists' });
  } catch (err) {
    console.error('Forgot password error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/reset-password', async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    const result = await pool.query('SELECT id FROM users WHERE reset_token = $1 AND reset_token_expiry > NOW()', [token]);

    if (result.rows.length === 0) return res.status(400).json({ error: 'Invalid or expired reset token' });

    const userId = result.rows[0].id;
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await pool.query('UPDATE users SET password = $1, reset_token = NULL, reset_token_expiry = NULL WHERE id = $2', [hashedPassword, userId]);

    res.json({ success: true, message: 'Password reset successfully' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'CTCS Cooperative API'
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 CTCS Cooperative Backend running on http://localhost:${PORT}`);
  console.log(`✅ Admin endpoints FIXED with full_name and account_balance support`);
  console.log(`✅ Excel import now uses member_id instead of email`);
  console.log(`✅ All status NULL values converted to 'pending'`);
});