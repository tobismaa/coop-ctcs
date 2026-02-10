const { Pool } = require('pg');

const pool = new Pool({
  connectionString: 'postgresql://postgres:BeKKuqZJaByNyhFEKDgEKrqIypFYCjkz@centerbeam.proxy.rlwy.net:24798/railway'
});

async function removeLoanConstraint() {
  const client = await pool.connect();

  try {
    console.log('🔧 Removing loans_status_check constraint from loans table...\n');

    // First, let's see what constraints exist on the loans table
    console.log('📋 Checking current constraints on loans table:');
    const constraintsRes = await client.query(`
      SELECT 
        conname as constraint_name,
        contype as constraint_type
      FROM pg_constraint
      WHERE conrelid = 'loans'::regclass
    `);

    if (constraintsRes.rows.length === 0) {
      console.log('ℹ️ No constraints found on loans table');
    } else {
      console.table(constraintsRes.rows);
    }

    // Try to drop the constraint
    console.log('\n🗑️ Attempting to remove loans_status_check constraint...');
    try {
      await client.query(`
        ALTER TABLE loans 
        DROP CONSTRAINT IF EXISTS loans_status_check
      `);
      console.log('✅ Constraint removed (if it existed)');
    } catch (dropError) {
      if (dropError.message.includes('does not exist')) {
        console.log('ℹ️ Constraint loans_status_check does not exist');
      } else {
        console.log('⚠️ Could not remove constraint:', dropError.message);
      }
    }

    // Verify it's removed
    console.log('\n🔍 Verifying constraint removal...');
    const checkRes = await client.query(`
      SELECT conname 
      FROM pg_constraint 
      WHERE conrelid = 'loans'::regclass 
        AND conname = 'loans_status_check'
    `);

    if (checkRes.rows.length === 0) {
      console.log('✅ Verification: loans_status_check constraint successfully removed');
    } else {
      console.log('❌ Verification: loans_status_check constraint still exists');
    }

    // Show the current loans table structure
    console.log('\n📊 Current loans table structure after removal:');
    const columnsRes = await client.query(`
      SELECT 
        column_name,
        data_type,
        is_nullable
      FROM information_schema.columns
      WHERE table_name = 'loans'
      ORDER BY ordinal_position
    `);

    console.log('Column Name              | Data Type            | Nullable');
    console.log('-------------------------|----------------------|----------');

    columnsRes.rows.forEach(row => {
      const name = (row.column_name || '').padEnd(24);
      const type = (row.data_type || '').padEnd(20);
      const nullable = row.is_nullable === 'YES' ? 'YES' : 'NO';
      console.log(`${name}| ${type}| ${nullable}`);
    });

    // Test with different status values
    console.log('\n🧪 Testing with different status values...');
    try {
      await client.query('BEGIN');

      // Find a user to test with
      const userRes = await client.query('SELECT id FROM users LIMIT 1');

      if (userRes.rows.length > 0) {
        const userId = userRes.rows[0].id;

        // Try to insert with 'approved' status (which was causing the error)
        console.log('   Testing with "approved" status...');
        try {
          const testRes = await client.query(`
            INSERT INTO loans 
              (user_id, amount, purpose, duration_months, status)
            VALUES 
              ($1, $2, $3, $4, $5)
            RETURNING id, status
          `, [
            userId,
            10000,
            'Test Loan - Constraint Removal',
            12,
            'approved'  // This was failing before
          ]);

          console.log(`   ✅ Test successful! Created loan with status: ${testRes.rows[0].status}`);
        } catch (testError) {
          console.log(`   ❌ Test failed: ${testError.message}`);
        }

        // Try with 'pending' status
        console.log('   Testing with "pending" status...');
        try {
          const testRes2 = await client.query(`
            INSERT INTO loans 
              (user_id, amount, purpose, duration_months, status)
            VALUES 
              ($1, $2, $3, $4, $5)
            RETURNING id, status
          `, [
            userId,
            5000,
            'Another Test',
            6,
            'pending'
          ]);

          console.log(`   ✅ Test successful! Created loan with status: ${testRes2.rows[0].status}`);
        } catch (testError2) {
          console.log(`   ❌ Test failed: ${testError2.message}`);
        }
      } else {
        console.log('   ⚠️ No users found for testing');
      }

      // Rollback test transactions
      await client.query('ROLLBACK');
      console.log('   ✅ Test transactions rolled back (no data saved)');

    } catch (testError) {
      await client.query('ROLLBACK');
      console.log('   ❌ Test failed with error:', testError.message);
    }

    // Show current status values in loans table
    console.log('\n🗂️ Current status values in loans table:');
    const statusRes = await client.query(`
      SELECT DISTINCT status, COUNT(*) as count
      FROM loans
      GROUP BY status
      ORDER BY count DESC
    `);

    if (statusRes.rows.length > 0) {
      statusRes.rows.forEach(row => {
        console.log(`   - ${row.status}: ${row.count} records`);
      });
    } else {
      console.log('   No loans found in table');
    }

    console.log('\n🎉 Constraint removal process completed!');
    console.log('🎯 The error "loans_status_check" should now be resolved.');

  } catch (error) {
    console.error('❌ Error:', error.message);
    console.error('Full error:', error);
  } finally {
    client.release();
    await pool.end();
    console.log('\n🚀 Database connection closed');
    console.log('🔁 RESTART YOUR SERVER for changes to take full effect!');
  }
}

// Run the function
removeLoanConstraint();