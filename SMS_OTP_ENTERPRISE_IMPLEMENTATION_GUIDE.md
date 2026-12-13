# Production SMS OTP Authentication Engine
## Complete Implementation Blueprint

**DLT-Compliant (TRAI India) • MyInboxMedia Gateway • Node.js / Express / TypeScript • MongoDB • React**

This document is an end-to-end implementation blueprint for phone-based OTP sign-up, sign-in, and contact verification. It is based on the supplied PDF. The source describes a copy-pasteable implementation for an Indian DLT SMS workflow.

> **Security note:** The source PDF contained a literal SMS gateway password. It has deliberately been replaced with a placeholder before committing this Markdown file. Do not commit real gateway credentials, API keys, JWT secrets, or production environment files. Store them in deployment secrets or a secret manager.

## Table of Contents

1. [Architecture & Workflow Overview](#1-architecture--workflow-overview)
2. [Indian Telecom DLT (TRAI) Mandatory Rules](#2-indian-telecom-dlt-trai-mandatory-rules)
3. [Environment Configuration](#3-environment-configuration)
4. [Database Schemas (MongoDB / Mongoose)](#4-database-schemas-mongodb--mongoose)
   - [4.1 OTP Model with Auto-Expiry (TTL)](#41-otp-model-with-auto-expiry)
   - [4.2 User Model Phone Fields & Partial Unique Index](#42-user-model-phone-fields--partial-unique-index)
5. [In-Memory Rate Limiter Middleware](#5-in-memory-rate-limiter-middleware)
6. [Gateway SMS Dispatcher Utility](#6-gateway-sms-dispatcher-utility)
7. [Contact Normalization Utility](#7-contact-normalization-utility)
8. [Authentication Controller](#8-authentication-controller)
9. [Express Route Definitions](#9-express-route-definitions)
10. [Frontend API & React Component Example](#10-frontend-api--react-component-example)
11. [Troubleshooting & Common Operator Error Codes](#11-troubleshooting--common-operator-error-codes)

---

## 1. Architecture & Workflow Overview

1. User enters a mobile number.
2. `normalizeIdentifier(input)` strips `+91`, leading `0`, spaces, and formatting, then resolves the value to a standard 10-digit Indian mobile number.
3. Find the user for the sign-in vs. sign-up check using `User.phoneNumber`, `phoneE164`, and common variations.
4. Generate a six-digit secure OTP using `crypto.randomInt(100000, 1000000)`.
5. Clear any previous pending OTP for this number.
6. Store the OTP in MongoDB with a five-minute TTL.
7. Dispatch the SMS using `sendOtpSms()`:
   - Format the number as `91XXXXXXXXXX`.
   - Validate with `/^91[6-9]\d{9}$/`.
   - Inject DLT parameters: 19-digit Principal Entity ID (`peid`), DLT Content Template ID (`templateid`), `msgtype: "13"`, and sender header (example: `MMAGNT`).
   - Encode the request as `application/x-www-form-urlencoded`.
   - POST to MyInboxMedia with a 15-second `AbortController` timeout.
8. Verify the gateway response by parsing its JSON response and checking both `response.ok` and `/submitted\s+successfully/i`.
9. On success, return HTTP 200 with `sentViaSms: true`. On failure, delete the newly created OTP; in production return HTTP 502, while the source blueprint allows a development OTP console fallback.

### Workflow diagram

```text
User enters mobile number
        |
        v
normalizeIdentifier(input)
        |
        v
Find user (sign-in / sign-up check)
        |
        v
Generate secure 6-digit OTP
        |
        v
Delete previous OTP and save new OTP (MongoDB TTL: 5 minutes)
        |
        v
sendOtpSms()
  - normalize to 91XXXXXXXXXX
  - validate Indian mobile number
  - attach DLT PE ID, template ID, msgtype=13, sender
  - form-url-encode request
  - POST to gateway (15s timeout)
        |
        v
Verify gateway response
       / \
      /   \
 SUCCESS  FAILURE
   |        |
HTTP 200   Delete OTP
          Production: HTTP 502
          Development: console fallback
```

---

## 2. Indian Telecom DLT (TRAI) Mandatory Rules

In India, commercial and transactional SMS cannot be sent without prior registration on a telecom DLT portal (for example, Jio, Airtel, Vodafone, Videocon, or BSNL DLT).

### Critical DLT requirements

1. **Principal Entity ID (`SMS_PEID`):** A unique 19-digit identifier assigned to the company. The source associates a missing or invalid value with gateway error `err:698`.
2. **Sender Header (`SMS_SENDER_ID`):** Exactly six alphabetic characters (example: `MMAGNT`).
3. **Approved Template ID (`SMS_OTP_TEMPLATE_ID`):** Registered under the applicable Service Implicit / Transactional category.
4. **Exact character matching:** The message must match the registered template character-for-character. Variable parts are represented by `{#var#}` on the DLT portal.

### Registered template example from the source

| Field | Example |
|---|---|
| Template ID | `1207170229964411279` |
| Template Name | `MAGNET_OTP_LOGIN` |
| Template Type | Service Implicit |

Exact registered text:

```text
Your OTP for verification is: {#var#}. Please use this code to complete the MAGNET verification process. MAGNET
```

> **Caution:** An extra space, period, or omitted brand name can cause the telecom firewall to reject the message before delivery. Confirm the exact currently approved DLT template in the operator portal before production use.

---

## 3. Environment Configuration

Add the following variables to the relevant local and production environment configuration. Use real values only in a secure secret store; never commit a populated `.env` file.

```dotenv
# SMS GATEWAY CONFIGURATION (MyInboxMedia / India DLT)
SMS_API_URL=https://myinboxmedia.in/api/sms/SendSMS
SMS_USER_ID=YOUR_SMS_USER_ID
SMS_PASSWORD=REPLACE_WITH_SECRET
SMS_SENDER_ID=MMAGNT
SMS_OTP_TEMPLATE_ID=YOUR_APPROVED_TEMPLATE_ID

# "13" = India DLT route. Do not use "16" for the India DLT route.
SMS_MSG_TYPE=13

# 19-digit DLT Principal Entity ID assigned by the telecom portal
SMS_PEID=YOUR_19_DIGIT_DLT_PEID

# Use development only locally; set production in the production environment.
NODE_ENV=development

# Required by the JWT implementation shown later.
# Generate a long, cryptographically random secret and store it outside source control.
JWT_SECRET=REPLACE_WITH_STRONG_RANDOM_SECRET
```

The PDF included example IDs and an actual-looking gateway password. The password has been removed from this repository copy. Verify all IDs against your own DLT and gateway account.

---

## 4. Database Schemas (MongoDB / Mongoose)

### 4.1 OTP Model with Auto-Expiry

**File:** `src/models/otp.model.ts`

```typescript
import mongoose, { Document, Schema } from "mongoose";

export interface IOtp extends Document {
  identifier: string; // Phone number or email
  otp: string;
  attempts: number;
  createdAt: Date;
}

const otpSchema = new Schema<IOtp>({
  identifier: {
    type: String,
    required: true,
    trim: true,
    index: true,
  },
  otp: {
    type: String,
    required: true,
  },
  attempts: {
    type: Number,
    default: 0,
  },
  createdAt: {
    type: Date,
    default: Date.now,
    expires: 300, // MongoDB TTL index: expires after 5 minutes
  },
});

// Compound index for instant lookups
otpSchema.index({ identifier: 1, otp: 1 });

export default mongoose.model<IOtp>("Otp", otpSchema);
```

### 4.2 User Model Phone Fields & Partial Unique Index

**File:** `src/models/user.model.ts`

The source recommends a partial unique index on verified phone numbers. This allows unverified records while ensuring that only one user owns a verified phone number.

```typescript
import mongoose, { Document, Schema } from "mongoose";

export interface IUser extends Document {
  phoneNumber?: string;      // Normalized 10 digits (e.g. "9876543210")
  phoneCountryCode?: string; // e.g. "+91"
  phoneE164?: string;        // International format (e.g. "+919876543210")
  isPhoneVerified: boolean;
  email?: string;
  isEmailVerified: boolean;
  role?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    phoneNumber: {
      type: String,
      trim: true,
    },
    phoneCountryCode: {
      type: String,
      trim: true,
      default: "+91",
    },
    phoneE164: {
      type: String,
      trim: true,
    },
    isPhoneVerified: {
      type: Boolean,
      default: false,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    role: {
      type: Schema.Types.ObjectId,
      ref: "Role",
    },
  },
  { timestamps: true }
);

// Unique verified phone index (prevents phone number squatting)
userSchema.index(
  { phoneNumber: 1 },
  {
    name: "phoneNumber_verified_unique",
    unique: true,
    partialFilterExpression: { isPhoneVerified: true },
  }
);

userSchema.index(
  { phoneE164: 1 },
  {
    name: "phoneE164_verified_unique",
    unique: true,
    partialFilterExpression: { isPhoneVerified: true },
  }
);

export default mongoose.model<IUser>("User", userSchema);
```

---

## 5. In-Memory Rate Limiter Middleware

**File:** `src/middlewares/rateLimiter.middleware.ts`

The source implementation uses an in-memory map to limit OTP requests and verification attempts without Redis.

```typescript
import { Request, Response, NextFunction } from "express";

interface RateLimitRecord {
  count: number;
  resetTime: number;
}

export const createRateLimiter = (options: {
  windowMs: number;
  max: number;
  message: string;
}) => {
  const store = new Map<string, RateLimitRecord>();

  // Periodic garbage collection every 5 minutes
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of store.entries()) {
      if (now > value.resetTime) {
        store.delete(key);
      }
    }
  }, 5 * 60 * 1000).unref();

  return (req: Request, res: Response, next: NextFunction) => {
    const ip =
      (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
      req.socket.remoteAddress ||
      "unknown-ip";

    const key = `${req.baseUrl || req.path}:${ip}`;
    const now = Date.now();
    const record = store.get(key);

    if (!record || now > record.resetTime) {
      store.set(key, { count: 1, resetTime: now + options.windowMs });
      return next();
    }

    if (record.count >= options.max) {
      const retryAfter = Math.ceil((record.resetTime - now) / 1000);
      res.setHeader("Retry-After", retryAfter.toString());
      res.status(429).json({
        status: 429,
        message: options.message,
        retryAfterSeconds: retryAfter,
      });
      return;
    }

    record.count++;
    next();
  };
};

// Max 5 OTP requests per minute per IP
export const otpSendRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 5,
  message:
    "Too many OTP requests from this device. Please wait a minute before requesting another OTP.",
});

// Max 10 verification attempts per minute per IP
export const otpVerifyRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 10,
  message: "Too many verification attempts. Please wait a minute and try again.",
});
```

---

## 6. Gateway SMS Dispatcher Utility

**File:** `src/utils/sms.ts`

### Key technical details in the source

1. Form-encoded body (`application/x-www-form-urlencoded`); the source notes JSON bodies can cause a .NET `NullReferenceException` on MyInboxMedia.
2. `SMS_MSG_TYPE="13"` selects the India DLT route.
3. The response parser checks for the phrase `submitted successfully`.
4. Indian mobile numbers are normalized to `91XXXXXXXXXX`.

```typescript
/**
 * SMS OTP sender via MyInboxMedia gateway (TRAI DLT compliant).
 */

const getSmsConfig = () => ({
  url: process.env.SMS_API_URL || "https://myinboxmedia.in/api/sms/SendSMS",
  userId: process.env.SMS_USER_ID || "",
  password: process.env.SMS_PASSWORD || "",
  senderId: process.env.SMS_SENDER_ID || "MMAGNT",
  templateId: process.env.SMS_OTP_TEMPLATE_ID || "",
  msgType: process.env.SMS_MSG_TYPE || "13", // 13 = India DLT route
  peId: (process.env.SMS_PEID || "").trim(), // Mandatory 19-digit DLT Principal Entity ID
});

const SMS_TIMEOUT_MS = 15000;

/** Exact DLT-approved template character-for-character */
export const buildOtpMessage = (otpCode: string): string =>
  `Your OTP for verification is: ${otpCode}. Please use this code to complete the MAGNET verification process. MAGNET`;

/**
 * Normalises any Indian mobile format to clean 91XXXXXXXXXX.
 * Handles: 9876543210, 09876543210, +919876543210, 91 98765 43210, etc.
 */
export const normaliseIndianMobile = (phone: string): string | null => {
  let digits = String(phone).replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  if (digits.length === 10) digits = `91${digits}`;
  return /^91[6-9]\d{9}$/.test(digits) ? digits : null;
};

/** Gateway returns e.g. [{"Response":"SMS Submitted Successfully. Message ID: 12345"}] */
const parseGatewayResponse = (raw: string): string => {
  try {
    const parsed = JSON.parse(raw);
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    return String(first?.Response ?? first?.Message ?? raw);
  } catch {
    return raw;
  }
};

/**
 * Dispatches an SMS OTP via the MyInboxMedia HTTP Gateway.
 * Returns true if accepted by the gateway, false otherwise.
 */
export const sendOtpSms = async (
  phoneNumber: string,
  otpCode: string
): Promise<boolean> => {
  const mobile = normaliseIndianMobile(phoneNumber);
  if (!mobile) {
    console.error(`[SMS API] Invalid mobile number: "${phoneNumber}"`);
    return false;
  }

  const cfg = getSmsConfig();
  if (!cfg.peId) {
    console.error(
      "[SMS API] SMS_PEID is missing in .env. Telecom operators will reject the SMS (err:698)."
    );
    return false;
  }

  // The gateway strictly requires x-www-form-urlencoded
  const body = new URLSearchParams({
    userid: cfg.userId,
    pwd: cfg.password,
    mobile,
    sender: cfg.senderId,
    msg: buildOtpMessage(otpCode),
    msgtype: cfg.msgType,
    peid: cfg.peId,
    templateid: cfg.templateId,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SMS_TIMEOUT_MS);

  try {
    const response = await fetch(cfg.url, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      signal: controller.signal,
    });

    const raw = await response.text();
    const result = parseGatewayResponse(raw);
    const success = response.ok && /submitted\s+successfully/i.test(result);

    if (success) {
      console.log(`[SMS API] OTP successfully sent to ${mobile}: ${result}`);
    } else {
      console.error(
        `[SMS API] Gateway rejected SMS to ${mobile} (HTTP ${response.status}): ${result.slice(0, 300)}`
      );
    }
    return success;
  } catch (error) {
    console.error("[SMS API] Network or dispatch error sending SMS OTP:", error);
    return false;
  } finally {
    clearTimeout(timer);
  }
};
```

---

## 7. Contact Normalization Utility

**File:** `src/utils/contact.ts`

```typescript
import { IUser } from "../models/user.model";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normalizePhone = (input: unknown): string | null => {
  const digits = String(input ?? "").replace(/\D/g, "");
  if (digits.length < 10) return null;
  return digits.slice(-10);
};

export const normalizeEmail = (input: unknown): string | null => {
  const email = String(input ?? "").trim().toLowerCase();
  return EMAIL_REGEX.test(email) ? email : null;
};

export const verifiedPhoneFilter = (phone: string | string[]) => ({
  phoneNumber: Array.isArray(phone) ? { $in: phone } : phone,
  isPhoneVerified: true,
});

export const verifiedEmailFilter = (email: string) => ({
  email,
  isEmailVerified: true,
});
```

---

## 8. Authentication Controller

**File:** `src/modules/auth/auth.controller.ts`

### Imports and OTP generation

```typescript
import { Request, Response } from "express";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import User, { IUser } from "../../models/user.model";
import Otp from "../../models/otp.model";
import { sendOtpSms } from "../../utils/sms";
import {
  normalizeEmail,
  normalizePhone,
  verifiedPhoneFilter,
} from "../../utils/contact";

// 6-digit cryptographically secure OTP
const generateOTP = (): string => crypto.randomInt(100000, 1000000).toString();

/**
 * Normalizes email vs phone input and formats E.164 and 10-digit components.
 */
export const normalizeIdentifier = (
  input: string,
  explicitE164?: string
): {
  identifier: string;
  isEmail: boolean;
  phoneDigits?: string;
  phoneE164?: string;
} => {
  const trimmed = String(input || "").trim();

  if (trimmed.includes("@")) {
    return { identifier: trimmed.toLowerCase(), isEmail: true };
  }

  if (explicitE164 && explicitE164.startsWith("+")) {
    const digits = explicitE164.replace(/\D/g, "");
    const last10 = digits.slice(-10);
    return {
      identifier: explicitE164,
      isEmail: false,
      phoneDigits: last10,
      phoneE164: explicitE164,
    };
  }

  const digits = trimmed.replace(/\D/g, "");
  const last10 = digits.length >= 10 ? digits.slice(-10) : digits;

  return {
    identifier: last10 || trimmed,
    isEmail: false,
    phoneDigits: last10,
    phoneE164: last10.length === 10 ? `+91${last10}` : undefined,
  };
};

/**
 * Matches user against phone variations (+91, 91, 0, or 10 digits)
 */
export const findUserByIdentifier = async (
  identifier: string,
  isEmail: boolean,
  phoneDigits?: string,
  phoneE164?: string
) => {
  if (isEmail) {
    return await User.findOne({ email: identifier.toLowerCase().trim() });
  }

  const variations = Array.from(
    new Set(
      [
        identifier,
        phoneDigits,
        phoneE164,
        phoneDigits ? `+91${phoneDigits}` : null,
        phoneDigits ? `91${phoneDigits}` : null,
        phoneDigits ? `0${phoneDigits}` : null,
      ].filter(Boolean) as string[]
    )
  );

  return await User.findOne({
    $or: [
      { phoneNumber: { $in: variations } },
      ...(phoneE164 ? [{ phoneE164 }] : []),
    ],
  });
};
```

### 8.1 Send OTP (Sign-Up / Sign-In)

```typescript
/**
 * POST /api/v1/auth/send-otp
 */
export const sendOtp = async (req: Request, res: Response): Promise<void> => {
  const rawIdentifier =
    req.body.identifier ||
    req.body.phone ||
    req.body.phoneNumber ||
    req.body.mobile ||
    req.body.email;
  const { action, phoneE164: explicitE164 } = req.body; // 'signin' | 'signup'

  if (!rawIdentifier) {
    res.status(400).json({
      status: 400,
      message: "Email or phone number is required",
    });
    return;
  }

  try {
    const { identifier, isEmail, phoneDigits, phoneE164 } =
      normalizeIdentifier(rawIdentifier, explicitE164);

    const existingUser = await findUserByIdentifier(
      identifier,
      isEmail,
      phoneDigits,
      phoneE164
    );

    if (action === "signup" && existingUser) {
      res.status(409).json({
        status: 409,
        message: "User already exists. Please login instead.",
      });
      return;
    }

    if (action === "signin" && !existingUser) {
      res.status(404).json({
        status: 404,
        message: "User not found. Please signup first.",
      });
      return;
    }

    const otpCode = generateOTP();

    // Invalidate existing pending OTPs
    await Otp.deleteMany({
      $or: [
        { identifier },
        { identifier: rawIdentifier },
        ...(phoneE164 ? [{ identifier: phoneE164 }] : []),
      ],
    });

    // Save new OTP record
    await new Otp({ identifier, otp: otpCode }).save();

    let smsSent = false;
    let emailSent = false;

    if (isEmail) {
      // Dispatch email OTP handler here...
      emailSent = true;
    } else {
      const isIndianNumber =
        (phoneDigits && phoneDigits.length === 10 && /^[6-9]/.test(phoneDigits)) ||
        identifier.startsWith("+91") ||
        (phoneE164 && phoneE164.startsWith("+91"));

      if (isIndianNumber) {
        smsSent = await sendOtpSms(phoneDigits || identifier, otpCode);

        // Production rollback if SMS fails
        if (!smsSent && process.env.NODE_ENV === "production") {
          await Otp.deleteMany({
            $or: [{ identifier }, { identifier: rawIdentifier }],
          });
          res.status(502).json({
            status: 502,
            message: "Failed to send OTP SMS. Please try again in a moment.",
          });
          return;
        } else if (!smsSent) {
          // In development mode, allow proceeding
          smsSent = true;
        }
      } else {
        // Handle International SMS Gateway if configured
        smsSent = true;
      }
    }

    const isProd = process.env.NODE_ENV === "production";
    console.log(
      `[OTP DISPATCH] Sent OTP to ${identifier}. SMS sent: ${smsSent}${!isProd ? ` [DEV CODE: ${otpCode}]` : ""}`
    );

    res.status(200).json({
      status: 200,
      message: "OTP sent successfully",
      data: { sentViaEmail: emailSent, sentViaSms: smsSent },
    });
  } catch (error) {
    console.error("sendOtp error:", error);
    res.status(500).json({
      status: 500,
      message: "Server error during OTP dispatch",
    });
  }
};
```

### 8.2 Verify OTP & Issue Tokens

```typescript
/**
 * POST /api/v1/auth/verify-otp
 */
export const verifyOtp = async (req: Request, res: Response): Promise<void> => {
  const rawIdentifier =
    req.body.identifier || req.body.phone || req.body.phoneNumber || req.body.email;
  const { otp, action, phoneE164: explicitE164 } = req.body;

  if (!rawIdentifier || !otp) {
    res.status(400).json({
      status: 400,
      message: "Identifier and OTP are required",
    });
    return;
  }

  try {
    const { identifier, isEmail, phoneDigits, phoneE164 } =
      normalizeIdentifier(rawIdentifier, explicitE164);

    const otpRecord = await Otp.findOne({
      $or: [
        { identifier },
        { identifier: rawIdentifier },
        ...(phoneE164 ? [{ identifier: phoneE164 }] : []),
      ],
    });

    if (!otpRecord) {
      res.status(400).json({
        status: 400,
        message: "Invalid or expired OTP",
      });
      return;
    }

    // Verify OTP matching
    if (otpRecord.otp !== String(otp).trim()) {
      otpRecord.attempts = (otpRecord.attempts || 0) + 1;

      if (otpRecord.attempts >= 5) {
        await Otp.deleteMany({
          $or: [{ identifier }, { identifier: rawIdentifier }],
        });
        res.status(429).json({
          status: 429,
          message: "Too many failed attempts. This OTP has expired. Please request a new OTP.",
        });
        return;
      }

      await otpRecord.save();
      const remaining = 5 - otpRecord.attempts;
      res.status(400).json({
        status: 400,
        message: `Invalid OTP. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`,
      });
      return;
    }

    // Valid OTP: delete it immediately to prevent reuse
    await Otp.deleteMany({
      $or: [
        { identifier },
        { identifier: rawIdentifier },
        ...(phoneE164 ? [{ identifier: phoneE164 }] : []),
      ],
    });

    let user = await findUserByIdentifier(
      identifier,
      isEmail,
      phoneDigits,
      phoneE164
    );

    if (action === "signup" && user) {
      res.status(409).json({
        status: 409,
        message: "User already exists. Please login instead.",
      });
      return;
    }

    if (action === "signin" && !user) {
      res.status(404).json({
        status: 404,
        message: "User not found. Please signup first.",
      });
      return;
    }

    // Create user if signing up
    if (!user) {
      user = new User({
        ...(isEmail
          ? { email: identifier, isEmailVerified: true }
          : {
              phoneNumber: phoneDigits || identifier,
              phoneE164: phoneE164 || `+91${phoneDigits}`,
              isPhoneVerified: true,
            }),
      });
      await user.save();
    } else {
      // Mark verified on existing account
      if (!isEmail && !user.isPhoneVerified) {
        user.isPhoneVerified = true;
        if (phoneDigits) user.phoneNumber = phoneDigits;
        if (phoneE164) user.phoneE164 = phoneE164;
        await user.save();
      }
    }

    // Generate JWT Tokens
    // Production must fail closed if JWT_SECRET is missing; do not use a default secret.
    const tokenSecret = process.env.JWT_SECRET || "default_jwt_secret";
    const accessToken = jwt.sign({ id: user._id }, tokenSecret, {
      expiresIn: "7d",
    });
    const refreshToken = jwt.sign({ id: user._id }, tokenSecret, {
      expiresIn: "30d",
    });

    res.status(200).json({
      status: 200,
      message: "Authentication successful",
      data: {
        accessToken,
        refreshToken,
        user: {
          id: user._id,
          email: user.email,
          phoneNumber: user.phoneNumber,
          phoneE164: user.phoneE164,
          isPhoneVerified: user.isPhoneVerified,
        },
      },
    });
  } catch (error) {
    console.error("verifyOtp error:", error);
    res.status(500).json({
      status: 500,
      message: "Server error during verification",
    });
  }
};
```

> **Source scope note:** The PDF table of contents mentions secondary phone linking (`sendContactOtp` and `verifyContactOtp`), but the supplied PDF does not include their implementation. No implementation has been invented here.

---

## 9. Express Route Definitions

**File:** `src/modules/auth/auth.routes.ts`

```typescript
import { Router } from "express";
import { sendOtp, verifyOtp } from "./auth.controller";
import {
  otpSendRateLimiter,
  otpVerifyRateLimiter,
} from "../../middlewares/rateLimiter.middleware";

const router = Router();

// Public Web & Mobile endpoints
router.post("/send-otp", otpSendRateLimiter, sendOtp);
router.post("/verify-otp", otpVerifyRateLimiter, verifyOtp);

export default router;
```

---

## 10. Frontend API & React Component Example

### 10.1 Frontend API Service

**File:** `src/services/authApi.ts`

```typescript
import axios from "axios";

const API = axios.create({
  baseURL: "https://your-domain.com/api/v1",
});

export const requestOtp = async (
  phone10Digits: string,
  action: "signin" | "signup"
) => {
  const response = await API.post("/auth/send-otp", {
    identifier: phone10Digits,
    phoneE164: `+91${phone10Digits}`,
    action,
  });
  return response.data;
};

export const submitOtpVerification = async (
  phone10Digits: string,
  otpCode: string,
  action: "signin" | "signup"
) => {
  const response = await API.post("/auth/verify-otp", {
    identifier: phone10Digits,
    phoneE164: `+91${phone10Digits}`,
    otp: otpCode,
    action,
  });
  return response.data;
};
```

### 10.2 React OTP Form Component

**File:** `src/components/PhoneOtpAuth.tsx`

```tsx
import React, { useState, useEffect } from "react";
import { requestOtp, submitOtpVerification } from "../services/authApi";

export const PhoneOtpAuth: React.FC = () => {
  const [phoneNumber, setPhoneNumber] = useState("");
  const [otp, setOtp] = useState("");
  const [step, setStep] = useState<"phone" | "otp">("phone");
  const [timer, setTimer] = useState(30);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  useEffect(() => {
    let interval: any = null;
    if (step === "otp" && timer > 0) {
      interval = setInterval(() => setTimer((prev) => prev - 1), 1000);
    }
    return () => clearInterval(interval);
  }, [step, timer]);

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage("");

    if (!/^[6-9]\d{9}$/.test(phoneNumber)) {
      setErrorMessage("Enter a valid 10-digit Indian mobile number");
      return;
    }

    try {
      setLoading(true);
      await requestOtp(phoneNumber, "signin");
      setStep("otp");
      setTimer(30);
    } catch (err: any) {
      setErrorMessage(
        err.response?.data?.message || "Failed to send OTP. Please try again."
      );
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage("");

    if (otp.length !== 6) {
      setErrorMessage("Please enter the 6-digit OTP");
      return;
    }

    try {
      setLoading(true);
      const res = await submitOtpVerification(phoneNumber, otp, "signin");
      localStorage.setItem("accessToken", res.data.accessToken);
      alert("Logged in successfully!");
    } catch (err: any) {
      setErrorMessage(err.response?.data?.message || "Invalid OTP code.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-md mx-auto p-6 bg-white rounded-xl shadow-md">
      <h2 className="text-xl font-bold text-gray-800 mb-4">
        {step === "phone" ? "Sign In via Phone" : "Verify OTP"}
      </h2>

      {errorMessage && (
        <div className="p-3 mb-4 text-sm text-red-700 bg-red-100 rounded-lg">
          {errorMessage}
        </div>
      )}

      {step === "phone" ? (
        <form onSubmit={handleSendOtp} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Mobile Number
            </label>
            <div className="flex">
              <span className="inline-flex items-center px-3 rounded-l-md border border-r-0 border-gray-300 bg-gray-50 text-gray-500 text-sm">
                +91
              </span>
              <input
                type="tel"
                maxLength={10}
                value={phoneNumber}
                onChange={(e) =>
                  setPhoneNumber(e.target.value.replace(/\D/g, ""))
                }
                placeholder="9876543210"
                className="flex-1 min-w-0 block w-full px-3 py-2 rounded-none rounded-r-md border border-gray-300 focus:ring-blue-500 focus:border-blue-500"
                required
              />
            </div>
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full py-2 px-4 border border-transparent rounded-md shadow-sm text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50"
          >
            {loading ? "Sending OTP..." : "Get OTP"}
          </button>
        </form>
      ) : (
        <form onSubmit={handleVerifyOtp} className="space-y-4">
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Enter 6-Digit OTP sent to +91 {phoneNumber}
            </label>
            <input
              type="text"
              maxLength={6}
              value={otp}
              onChange={(e) => setOtp(e.target.value.replace(/\D/g, ""))}
              placeholder="123456"
              className="block w-full px-3 py-2 border border-gray-300 rounded-md tracking-widest text-center text-lg font-bold"
              required
            />
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full py-2 px-4 rounded-md text-white bg-green-600 hover:bg-green-700 font-medium"
          >
            {loading ? "Verifying..." : "Verify & Continue"}
          </button>
          <div className="flex justify-between items-center text-sm pt-2">
            <button
              type="button"
              onClick={() => setStep("phone")}
              className="text-gray-500 hover:underline"
            >
              Change Number
            </button>
            <button
              type="button"
              disabled={timer > 0 || loading}
              onClick={handleSendOtp}
              className="text-blue-600 hover:underline disabled:text-gray-400"
            >
              {timer > 0 ? `Resend in ${timer}s` : "Resend OTP"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};
```

---

## 11. Troubleshooting & Common Operator Error Codes

The source lists the following errors encountered while testing with Indian telecom SMS gateways (MyInboxMedia / Airtel / Jio).

| Error code / message | Cause described in source | Resolution described in source |
|---|---|---|
| `err:698` — PE ID missing or invalid | `SMS_PEID` is empty or not 19 digits. | Add the DLT Principal Entity ID in `.env`. |
| `err:5308` — Template ID blank / route mismatch | `msgtype` was set to `"16"` (UAE/international) or template ID was omitted. | Set `SMS_MSG_TYPE=13` and verify `SMS_OTP_TEMPLATE_ID`. |
| `NullReferenceException` — HTTP 500 / unhandled exception | Payload was posted as JSON (`application/json`). | Use `application/x-www-form-urlencoded` with `URLSearchParams`. |
| Template mismatch | Message text differs from the DLT-approved text, even by one letter or space. | Match the approved text character-for-character with `buildOtpMessage()`. |
| Invalid mobile | Number contains non-digits, has the wrong length, or does not start with 6–9 after normalization. | Run through `normaliseIndianMobile()` before dispatch. |

---

## Implementation review notes (not additional source implementation)

The following are security and deployment caveats visible from the supplied sample code. They should be addressed before treating the sample as production-ready:

- **JWT fallback:** The sample uses `process.env.JWT_SECRET || "default_jwt_secret"`. Remove the fallback and fail startup if a strong secret is missing. Prefer separate signing keys and policies for access and refresh tokens.
- **OTP storage:** The sample stores OTP values in plaintext. Store a keyed hash instead, compare safely, and enforce expiry/attempt limits atomically.
- **Rate limiting:** The in-memory limiter is per-process and will not coordinate across multiple Node instances. Use Redis or a shared rate-limit store in horizontally scaled deployments. Trust `X-Forwarded-For` only when Express proxy trust is configured for known proxies.
- **OTP delivery fallback:** The development fallback must never be enabled in production. Do not log OTPs or full phone numbers in production logs.
- **Token storage:** The React example stores the access token in `localStorage`. Evaluate an HttpOnly, Secure, SameSite cookie-based design where appropriate and apply CSRF protections when cookie authentication is used.
- **Input validation and abuse controls:** Validate `action`, identifier formats, request sizes, resend cooldowns, per-identifier limits, and gateway response shape. Apply generic responses where needed to reduce account enumeration.
- **OTP lifecycle:** Use atomic attempt increments and consume-once semantics to prevent concurrent verification races. MongoDB TTL cleanup is asynchronous; check the OTP's age explicitly during verification.
- **SMS cost controls:** Add per-number and per-account quotas, monitoring, alerting, and gateway spend limits to mitigate SMS pumping.
- **Contact linking:** The source table of contents mentions `sendContactOtp` and `verifyContactOtp`, but their code is absent from the PDF. Implement and test those flows separately if required.

These notes are review observations, not claims that the original PDF implemented these controls.

