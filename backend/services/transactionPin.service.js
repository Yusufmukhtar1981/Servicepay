const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const User = require("../models/user.model");
const { validateTransactionPin } = require("../utils/passwordPolicy");

const bcryptHash = (value) =>
  typeof value === "string" && /^\$2[aby]\$\d{2}\$/.test(value);

const legacyPin = (value) =>
  typeof value === "string" && /^\d{4}$/.test(value);
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

const pinError = (message, code, statusCode) => {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
};

const loadTransactionPinUser = async (userId, session) => {
  let query = User.findById(userId).select(
    "+transactionPin +transactionPinFailedAttempts +transactionPinLockedUntil +transactionPinAttemptVersion transactionPinSet role fullName"
  );
  if (session) query = query.session(session);
  const user = await query;
  if (!user) {
    throw pinError("User account not found.", "USER_NOT_FOUND", 404);
  }
  return user;
};

// Message readable by already-released apps, which show it unchanged.
const lockedError = (lockedUntil) => {
  const seconds = Math.max(1, Math.ceil((new Date(lockedUntil).getTime() - Date.now()) / 1000));
  const minutes = Math.ceil(seconds / 60);
  const error = pinError(
    `Transaction PIN verification is temporarily locked. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, ` +
      "or use Forgot/Reset PIN in your Profile.",
    "TRANSACTION_PIN_LOCKED",
    429
  );
  error.retryAfterSeconds = seconds;
  error.lockedUntil = new Date(lockedUntil).toISOString();
  return error;
};

const assertPinNotLocked = (user) => {
  if (user.transactionPinLockedUntil &&
      new Date(user.transactionPinLockedUntil).getTime() > Date.now()) {
    throw lockedError(user.transactionPinLockedUntil);
  }
};

// A lock that has run out also ends its failed-attempt count. Without this the
// old count of five re-locked the account on every later attempt, forever.
const clearExpiredPinLock = (userId, now) => User.updateOne(
  { _id: userId, transactionPinLockedUntil: { $lte: now } },
  {
    $set: { transactionPinFailedAttempts: 0, transactionPinLockedUntil: null },
    $inc: { transactionPinAttemptVersion: 1 },
  }
);

// Removes one counted attempt that told the caller nothing new.
const releasePinAttempt = (userId) => User.updateOne(
  { _id: userId, transactionPinFailedAttempts: { $gt: 0 } },
  { $inc: { transactionPinFailedAttempts: -1 } }
);

// The same wrong PIN re-sent for the same payment request (a retry or double
// tap) is one mistake. Only keyed hashes are held, briefly, in memory.
const REPEAT_WINDOW_MS = 60 * 1000;
const repeatSecret = crypto.randomBytes(32);
const recentFailures = new Map();
const failureKey = (userId, requestKey, pin) => requestKey
  ? crypto.createHmac("sha256", repeatSecret)
    .update(JSON.stringify([String(userId), String(requestKey), pin])).digest("hex")
  : null;
const isRepeatFailure = (key) => {
  if (!key) return false;
  const now = Date.now();
  if ((recentFailures.get(key) || 0) > now) return true;
  if (recentFailures.size >= 5000) recentFailures.delete(recentFailures.keys().next().value);
  recentFailures.set(key, now + REPEAT_WINDOW_MS);
  return false;
};

const reservePinAttempt = async (user) => {
  for (;;) {
    const now = new Date();
    await clearExpiredPinLock(user._id, now);
    const current = await User.findById(user._id).select(
      "+transactionPinFailedAttempts +transactionPinLockedUntil +transactionPinAttemptVersion"
    );
    assertPinNotLocked(current);
    const version = Number(current.transactionPinAttemptVersion || 0);
    const attempts = Number(current.transactionPinFailedAttempts || 0);
    const versionFilter = version === 0
      ? { $or: [
          { transactionPinAttemptVersion: 0 },
          { transactionPinAttemptVersion: { $exists: false } },
        ] }
      : { transactionPinAttemptVersion: version };

    if (attempts >= MAX_FAILED_ATTEMPTS) {
      const locked = await User.findOneAndUpdate(
        { _id: user._id, ...versionFilter },
        {
          $set: { transactionPinLockedUntil: new Date(now.getTime() + LOCK_DURATION_MS) },
          $inc: { transactionPinAttemptVersion: 1 },
        },
        { new: true }
      );
      if (!locked) continue;
      throw lockedError(locked.transactionPinLockedUntil ||
        new Date(now.getTime() + LOCK_DURATION_MS));
    }

    const reservation = await User.findOneAndUpdate(
      {
        _id: user._id,
        $and: [
          versionFilter,
          { $or: [
            { transactionPinLockedUntil: null },
            { transactionPinLockedUntil: { $exists: false } },
            { transactionPinLockedUntil: { $lte: now } },
          ] },
        ],
      },
      { $inc: { transactionPinFailedAttempts: 1, transactionPinAttemptVersion: 1 } },
      { new: true }
    ).select("+transactionPinFailedAttempts +transactionPinLockedUntil +transactionPinAttemptVersion");
    if (reservation) return reservation;
  }
};

const clearReservedPinAttempt = async (user, reservationVersion, session) => {
  let query = User.updateOne(
    { _id: user._id, transactionPinAttemptVersion: reservationVersion },
    { $set: { transactionPinFailedAttempts: 0, transactionPinLockedUntil: null } }
  );
  if (session) query = query.session(session);
  const result = await query;
  if (result.modifiedCount !== 1) {
    // A later verification already owns the current reservation version.
    // Wait briefly for that verifier to either clear a correct attempt or
    // persist/lock a failed one. This permits concurrent correct requests
    // without weakening fail-closed behavior for parallel PIN guesses.
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const current = await User.findById(user._id).select(
        "+transactionPinFailedAttempts +transactionPinLockedUntil"
      );
      assertPinNotLocked(current);
      if (Number(current.transactionPinFailedAttempts || 0) === 0) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    throw pinError(
      "Another transaction PIN verification is still being completed. Please try again.",
      "TRANSACTION_PIN_RETRY_REQUIRED",
      429
    );
  }
  return true;
};

const hasUsablePin = (user) =>
  bcryptHash(user.transactionPin) || legacyPin(user.transactionPin);

const repairPinStatus = async (user, session) => {
  const set = hasUsablePin(user);
  if (user.transactionPinSet !== set) {
    user.transactionPinSet = set;
    await user.save({ session, validateBeforeSave: false });
  }
  return set;
};

const inspectTransactionPinStatus = async (userId, { session } = {}) => {
  const user = await loadTransactionPinUser(userId, session);
  const transactionPinSet = await repairPinStatus(user, session);
  return { user, transactionPinSet };
};

const requireNewPin = (pin) => {
  const check = validateTransactionPin(pin);
  if (!check.valid) {
    throw pinError(check.message, "INVALID_TRANSACTION_PIN", 400);
  }
  return String(pin).trim();
};

const setTransactionPin = async (
  userId,
  newPin,
  { allowExisting = true, session } = {}
) => {
  const pin = requireNewPin(newPin);
  const user = await loadTransactionPinUser(userId, session);
  const exists = await repairPinStatus(user, session);
  if (exists && !allowExisting) {
    throw pinError(
      "Transaction PIN has already been created.",
      "TRANSACTION_PIN_ALREADY_SET",
      409
    );
  }
  user.setTransactionPin(pin);
  // A newly set PIN starts with no failed attempts or lock.
  user.transactionPinFailedAttempts = 0;
  user.transactionPinLockedUntil = null;
  user.transactionPinAttemptVersion = Number(user.transactionPinAttemptVersion || 0) + 1;
  await user.save({ session });
  return { user, transactionPinSet: true };
};

const verifyTransactionPin = async (userId, enteredPin,
  { session, requestKey, comparePin = (pin, hash) => bcrypt.compare(pin, hash) } = {}) => {
  const pin = String(enteredPin || "").trim();
  if (!/^\d{4}$/.test(pin)) {
    throw pinError(
      "Enter a valid 4-digit transaction PIN.",
      "INVALID_TRANSACTION_PIN",
      400
    );
  }
  const user = await loadTransactionPinUser(userId, session);
  assertPinNotLocked(user);
  if (!(await repairPinStatus(user, session))) {
    throw pinError(
      "Please create your transaction PIN first.",
      "TRANSACTION_PIN_NOT_SET",
      400
    );
  }

  const reservation = await reservePinAttempt(user);
  const storedPin = user.transactionPin;
  let correct;
  try {
    correct = bcryptHash(storedPin)
      ? await require("./dataPerformance.service").measureDataStage("security.pin_hash",
        () => comparePin(pin, storedPin))
      : pin === storedPin;
  } catch (error) {
    // A server failure is not a wrong PIN.
    await releasePinAttempt(user._id).catch(() => {});
    throw error;
  }
  if (!correct) {
    if (isRepeatFailure(failureKey(user._id, requestKey, pin))) {
      await releasePinAttempt(user._id);
    } else if (Number(reservation.transactionPinFailedAttempts || 0) >= MAX_FAILED_ATTEMPTS) {
      await User.updateOne(
        { _id: user._id, transactionPinAttemptVersion: reservation.transactionPinAttemptVersion },
        { $set: { transactionPinLockedUntil: new Date(Date.now() + LOCK_DURATION_MS) } }
      );
    }
    throw pinError(
      "Incorrect transaction PIN.",
      "INCORRECT_TRANSACTION_PIN",
      401
    );
  }

  // Security admission state is independent of a caller's business
  // transaction. In particular, a transaction snapshot cannot safely clear a
  // reservation that was deliberately persisted outside that transaction.
  await clearReservedPinAttempt(user, reservation.transactionPinAttemptVersion);

  // Legacy plaintext values are upgraded only after authenticating the PIN.
  if (!bcryptHash(storedPin)) {
    user.setTransactionPin(pin);
    // Assigning the same legacy value does not mark a Mongoose path dirty;
    // explicitly mark it so the schema pre-save hook replaces it with bcrypt.
    user.markModified("transactionPin");
    await user.save({ session });
  }
  return { user, transactionPinSet: true };
};

const changeTransactionPin = async (
  userId,
  currentPin,
  newPin,
  { session } = {}
) => {
  const nextPin = requireNewPin(newPin);
  if (String(currentPin || "").trim() === nextPin) {
    throw pinError(
      "New transaction PIN must be different from the current PIN.",
      "TRANSACTION_PIN_UNCHANGED",
      400
    );
  }
  await verifyTransactionPin(userId, currentPin, { session });
  return setTransactionPin(userId, nextPin, { session });
};

const resetTransactionPin = async (userId, newPin, options = {}) =>
  setTransactionPin(userId, newPin, { ...options, allowExisting: true });

module.exports = {
  inspectTransactionPinStatus,
  setTransactionPin,
  verifyTransactionPin,
  changeTransactionPin,
  resetTransactionPin,
  loadTransactionPinUser,
  MAX_FAILED_ATTEMPTS,
  LOCK_DURATION_MS,
};