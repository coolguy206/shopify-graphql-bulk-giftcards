require('dotenv').config();

const fs = require('fs');
const csv = require('csv-parser');

// -------------------------------------------------------------
// CONFIGURATION (Loaded from .env)
// -------------------------------------------------------------
const SHOPIFY_STORE = process.env.SHOPIFYURL_LIVE;
const CLIENT_ID = process.env.SHOPIFYCLIENTID_LIVE;
const CLIENT_SECRET = process.env.SHOPIFYSECRET_LIVE;

// Mode toggle:
// true  = Merchandise Credit Mode (requires valid customer_email in Shopify)
// false = Bulk Gift Card Mode (customer_email is optional; issues unassigned cards if blank)
const REQUIRE_CUSTOMER = (process.env.REQUIRE_CUSTOMER || 'false').toLowerCase() === 'true';

const CSV_FILE_PATH = process.env.CSV_FILE_PATH || './gift-cards.csv';
const ERROR_LOG_PATH = './errors.txt';
const NOT_UPLOADED_PATH = './not-uploaded.txt';

const OAUTH_URL = `https://${SHOPIFY_STORE}/admin/oauth/access_token`;
const GRAPHQL_URL = `https://${SHOPIFY_STORE}/admin/api/2026-04/graphql.json`;

const FIND_CUSTOMER_QUERY = `
  query findCustomer($query: String!) {
    customers(first: 1, query: $query) {
      edges {
        node {
          id
        }
      }
    }
  }
`;

const CREATE_MUTATION = `
  mutation giftCardCreate($input: GiftCardCreateInput!) {
    giftCardCreate(input: $input) {
      giftCard {
        id
      }
      userErrors {
        field
        message
        code
      }
    }
  }
`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function logError(message, details = '') {
  const timestamp = new Date().toISOString();
  const detailedString = typeof details === 'object' ? JSON.stringify(details, null, 2) : details;
  const logMessage = `[${timestamp}] ${message} ${detailedString}\n`;

  console.error(message, details);
  fs.appendFileSync(ERROR_LOG_PATH, logMessage);
}

function logSkippedRecord(code, email, reason) {
  const logMessage = `Code: ${code.padEnd(12)} | Email: ${(email || '[UNASSIGNED]').padEnd(40)} | Reason: ${reason}\n`;
  fs.appendFileSync(NOT_UPLOADED_PATH, logMessage);
}

async function getAdminAccessToken() {
  console.log('Authenticating with Shopify via OAuth Client Credentials...');

  if (!SHOPIFY_STORE || !CLIENT_ID || !CLIENT_SECRET) {
    logError('Configuration Error: Missing SHOPIFYURL_LIVE, SHOPIFYCLIENTID_LIVE, or SHOPIFYSECRET_LIVE in .env');
    return null;
  }

  try {
    const bodyParams = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: 'client_credentials',
      scopes: 'read_customers,write_customers,read_gift_cards,write_gift_cards'
    });

    const response = await fetch(OAUTH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: bodyParams.toString()
    });

    const data = await response.json();
    return data.access_token || null;
  } catch (err) {
    logError('OAuth network failure:', err.message);
    return null;
  }
}

async function findCustomerIdByEmail(email, token) {
  try {
    const response = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token
      },
      body: JSON.stringify({
        query: FIND_CUSTOMER_QUERY,
        variables: { query: `email:${email}` }
      })
    });

    const result = await response.json();

    if (result.errors) {
      logError(`GraphQL error looking up customer email [${email}]:`, result.errors);
      return null;
    }

    const edges = result.data?.customers?.edges || [];
    return edges.length > 0 ? edges[0].node.id : null;
  } catch (err) {
    logError(`Network error querying customer email [${email}]:`, err.message);
    return null;
  }
}

async function uploadToShopify(giftCardInput, token) {
  try {
    const response = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': token
      },
      body: JSON.stringify({
        query: CREATE_MUTATION,
        variables: { input: giftCardInput }
      })
    });

    const result = await response.json();

    if (result.errors) {
      logError(`Fatal GraphQL Schema Error for code [${giftCardInput.code}]:`, result.errors);
      return { success: false, reason: 'GraphQL Schema Error' };
    }

    const giftCardResult = result.data?.giftCardCreate;
    if (giftCardResult?.userErrors?.length > 0) {
      logError(`Shopify rejected code [${giftCardInput.code}]:`, giftCardResult.userErrors);
      const errorMsg = giftCardResult.userErrors.map((e) => `${e.field}: ${e.message}`).join(', ');
      return { success: false, reason: `Shopify Rejected: ${errorMsg}` };
    }

    const assignmentLabel = giftCardInput.customerId ? 'Customer-Linked' : 'Unassigned';
    console.log(`\x1b[32m✅ Synced Gift Card (${assignmentLabel}): ${giftCardInput.code}\x1b[0m`);
    return { success: true };
  } catch (err) {
    logError(`Network request failed for code [${giftCardInput.code}]:`, err.message);
    return { success: false, reason: `Network Failure: ${err.message}` };
  }
}

function processCsvFile(token) {
  return new Promise((resolve, reject) => {
    const rows = [];

    if (!fs.existsSync(CSV_FILE_PATH)) {
      logError(`CSV file not found at path: ${CSV_FILE_PATH}`);
      return resolve();
    }

    fs.createReadStream(CSV_FILE_PATH)
      .pipe(csv())
      .on('data', (data) => rows.push(data))
      .on('error', (err) => {
        logError('CSV Stream Error:', err.message);
        reject(err);
      })
      .on('end', async () => {
        const modeLabel = REQUIRE_CUSTOMER
          ? 'Merchandise Credit Mode (Customer Email Required)'
          : 'Bulk Gift Card Mode (Customer Email Optional)';

        console.log(`\nMode: ${modeLabel}`);
        console.log(`Processing file: ${CSV_FILE_PATH} (${rows.length} rows)\n`);

        let skippedCount = 0;
        let successCount = 0;

        for (const row of rows) {
          const cleanRow = {};
          for (const header in row) {
            const normalizedKey = header.toLowerCase().trim().replace(/[\r\n]/g, '');
            cleanRow[normalizedKey] = row[header] ? row[header].trim() : '';
          }

          const originalCode = cleanRow.code || '[MISSING CODE]';
          const targetEmail = cleanRow.customer_email || '';

          // 1. Validate core fields (and email if REQUIRE_CUSTOMER=true)
          if (!cleanRow.code || !cleanRow.initial_value || (REQUIRE_CUSTOMER && !targetEmail)) {
            const reason = REQUIRE_CUSTOMER
              ? 'Missing required fields (code, initial_value, or customer_email)'
              : 'Missing required fields (code or initial_value)';

            console.warn(`⚠️ Skipping row [${originalCode}]: ${reason}`);
            logSkippedRecord(originalCode, targetEmail, reason);
            skippedCount++;
            continue;
          }

          // 2. Validate Shopify gift card code length (8-20 characters)
          if (originalCode.length < 8 || originalCode.length > 20) {
            logError(
              `❌ [VALIDATION FAILURE]: Gift card code "${originalCode}" must be 8-20 characters (got ${originalCode.length}).`
            );
            logSkippedRecord(originalCode, targetEmail, `Invalid code length (${originalCode.length} chars)`);
            skippedCount++;
            continue;
          }

          // 3. Resolve customer ID if an email is provided
          let customerId = null;
          if (targetEmail) {
            customerId = await findCustomerIdByEmail(targetEmail, token);

            if (!customerId) {
              logError(`⚠️ [CUSTOMER NOT FOUND]: No profile matching "${targetEmail}". Skipping code ${originalCode}.`);
              logSkippedRecord(originalCode, targetEmail, 'Customer profile not found in Shopify');
              skippedCount++;
              continue;
            }
          }

          // 4. Construct GraphQL input payload
          const giftCardInput = {
            code: originalCode,
            initialValue: parseFloat(cleanRow.initial_value),
            note: cleanRow.note || ''
          };

          if (customerId) {
            giftCardInput.customerId = customerId;
          }

          if (cleanRow.expires_on) {
            giftCardInput.expiresOn = cleanRow.expires_on;
          }

          // 5. Execute mutation
          const uploadResult = await uploadToShopify(giftCardInput, token);

          if (!uploadResult.success) {
            logSkippedRecord(originalCode, targetEmail, uploadResult.reason);
            skippedCount++;
          } else {
            successCount++;
          }

          await sleep(250);
        }

        console.log(`\n📊 Session Summary:`);
        console.log(`   Success: ${successCount}`);
        console.log(`   Skipped: ${skippedCount} (See ${NOT_UPLOADED_PATH} for details)`);
        resolve();
      });
  });
}

async function runImporter() {
  fs.writeFileSync(ERROR_LOG_PATH, `--- Error Log Session Started: ${new Date().toISOString()} ---\n`);
  fs.writeFileSync(NOT_UPLOADED_PATH, `--- Skipped Records Session Started: ${new Date().toISOString()} ---\n`);

  const dynamicToken = await getAdminAccessToken();
  if (!dynamicToken) {
    logError('Failed to obtain OAuth access token. Exiting.');
    return;
  }

  await processCsvFile(dynamicToken);
  console.log('\n🏁 Importer complete!');
}

runImporter();
