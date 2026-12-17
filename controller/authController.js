const User = require('../models/user');
const OTP = require('../models/otp');
const ActivityLog = require('../models/activityLog');

const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');

const uploadsDir = path.join(__dirname, '..', 'uploads');

const removeLocalUpload = (imagePath) => {
    if (!imagePath || typeof imagePath !== 'string' || !imagePath.startsWith('/uploads/')) return;
    const filename = path.basename(imagePath);
    if (!filename || filename === '.' || filename === '..') return;
    fs.unlink(path.join(uploadsDir, filename), (error) => {
        if (error && error.code !== 'ENOENT') {
            console.error('Upload cleanup error:', error.message);
        }
    });
};

const removeFailedUpload = (file) => {
    if (!file?.path) return;
    fs.unlink(file.path, (error) => {
        if (error && error.code !== 'ENOENT') {
            console.error('Failed upload cleanup error:', error.message);
        }
    });
};

const normalizeEmail = (email) => String(email || '').trim().toLowerCase();

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Case-insensitive match so older accounts saved with mixed-case emails still work.
const findUserByEmail = (email) => User.findOne({
    email: new RegExp(`^${escapeRegex(email)}$`, 'i')
});


// Email delivery
// Railway (Free/Trial/Hobby) blocks outbound SMTP. HTTPS email APIs are
// supported first: Brevo (BREVO_API_KEY) or Resend (RESEND_API_KEY).
const EMAIL_HOST = process.env.EMAIL_HOST || 'smtp.gmail.com';
const EMAIL_PORT = Number(process.env.EMAIL_PORT) || 587;
const EMAIL_SECURE = process.env.EMAIL_SECURE === 'true';
const EMAIL_FROM = process.env.EMAIL_FROM || process.env.EMAIL_USER;

const isRailwayDeployment = Boolean(
  process.env.RAILWAY_ENVIRONMENT ||
  process.env.RAILWAY_ENVIRONMENT_ID ||
  process.env.RAILWAY_PUBLIC_DOMAIN ||
  process.env.RAILWAY_PRIVATE_DOMAIN ||
  process.env.RAILWAY_SERVICE_ID
);

const createMailTransport = (port, secure) => nodemailer.createTransport({
  host: EMAIL_HOST,
  port,
  secure,
  family: 4,
  connectionTimeout: 8000,
  greetingTimeout: 8000,
  socketTimeout: 15000,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// Prefer configured port; also fall back to SMTPS 465 for Gmail when the
// default STARTTLS port is unavailable on the network.
const mailTransports = [createMailTransport(EMAIL_PORT, EMAIL_SECURE)];
if (!process.env.EMAIL_PORT && EMAIL_PORT === 587) {
  mailTransports.push(createMailTransport(465, true));
}

const parseSender = (value) => {
  const raw = String(value || '').trim();
  const match = raw.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (match) {
    return {
      name: match[1].replace(/^"|"$/g, '').trim() || 'All Desert Appliance',
      email: match[2].trim()
    };
  }
  return { name: 'All Desert Appliance', email: raw };
};

const textToHtml = (text) => `<p>${escapeHtml(text || '').replace(/\n/g, '<br>')}</p>`;

const getEmailTimeoutSignal = () =>
  typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(15000)
    : undefined;

const sendViaBrevo = async ({ to, subject, text, html }) => {
  const sender = parseSender(EMAIL_FROM);

  if (!sender.email) {
    throw new Error('EMAIL_FROM (verified sender email) is required for Brevo');
  }

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': process.env.BREVO_API_KEY
    },
    body: JSON.stringify({
      sender,
      to: [{ email: to }],
      subject,
      htmlContent: html || textToHtml(text),
      textContent: text
    }),
    signal: getEmailTimeoutSignal()
  });

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw new Error(`Brevo email failed (${response.status}): ${details.slice(0, 300)}`);
  }

  return response.json().catch(() => ({}));
};

const sendViaResend = async ({ to, subject, text, html }) => {
  const sender = parseSender(EMAIL_FROM);

  if (!sender.email) {
    throw new Error('EMAIL_FROM (verified sender email) is required for Resend');
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`
    },
    body: JSON.stringify({
      from: sender.name ? `${sender.name} <${sender.email}>` : sender.email,
      to: [to],
      subject,
      html: html || textToHtml(text),
      text
    }),
    signal: getEmailTimeoutSignal()
  });

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw new Error(`Resend email failed (${response.status}): ${details.slice(0, 300)}`);
  }

  return response.json().catch(() => ({}));
};

const sendEmail = async ({ to, subject, text, html }) => {
  if (process.env.BREVO_API_KEY) {
    return sendViaBrevo({ to, subject, text, html });
  }

  if (process.env.RESEND_API_KEY) {
    return sendViaResend({ to, subject, text, html });
  }

  if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    throw new Error('Email service is not configured');
  }

  // SMTP is blocked on Railway Free/Trial/Hobby plans. Set ALLOW_SMTP=true
  // only after upgrading to a plan that allows outbound SMTP.
  if (process.env.ALLOW_SMTP !== 'true' && (isRailwayDeployment || process.env.NODE_ENV === 'production')) {
    throw new Error('Outbound SMTP is blocked on this hosting plan. Add BREVO_API_KEY or RESEND_API_KEY to the backend environment.');
  }

  let lastError = null;
  const maxAttempts = Math.max(2, mailTransports.length);

  // SMTP connections can fail transiently, so retry across available ports.
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const transport = mailTransports[(attempt - 1) % mailTransports.length];

    try {
      return await transport.sendMail({
        from: EMAIL_FROM,
        to,
        subject,
        text,
        html
      });
    } catch (error) {
      lastError = error;
      console.error(`Email send attempt ${attempt} failed:`, error.code || error.message);
      if (attempt < maxAttempts) {
        await wait(500 * attempt);
      }
    }
  }

  throw lastError;
};

const EMAIL_CHANGE_OTP_MINUTES = 10;
const EMAIL_CHANGE_RESEND_SECONDS = 60;
const EMAIL_CHANGE_MAX_ATTEMPTS = 5;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PUBLIC_USER_EXCLUDE = '-password -resetPasswordOTP -resetPasswordOTPExpiry -emailChangeOTP -emailChangeOTPExpiry -emailChangeOTPAttempts';

const generateOtp = () => crypto.randomInt(100000, 1000000).toString();

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[character]));

const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const buildEmailChangeText = (username, otp) => `Hi ${username || 'there'},

Your All Desert Appliance email verification code is ${otp}.

Enter this code to confirm your new email address. It expires in ${EMAIL_CHANGE_OTP_MINUTES} minutes.

If you did not request this change, you can ignore this email and your current email will stay unchanged.`;

const buildEmailChangeHtml = (username, otp) => `
  <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; color: #111827;">
    <h2 style="margin: 0 0 12px;">Verify your new email</h2>
    <p style="margin: 0 0 16px; line-height: 1.6;">Hi ${escapeHtml(username || 'there')},</p>
    <p style="margin: 0 0 16px; line-height: 1.6;">Use the verification code below to confirm your new All Desert Appliance email address.</p>
    <div style="display: inline-block; padding: 14px 24px; border-radius: 10px; background: #F7CF21; color: #111827; font-size: 28px; font-weight: 700; letter-spacing: 6px;">${otp}</div>
    <p style="margin: 16px 0 0; line-height: 1.6;">This code expires in ${EMAIL_CHANGE_OTP_MINUTES} minutes.</p>
    <p style="margin: 16px 0 0; font-size: 13px; color: #6b7280; line-height: 1.6;">If you did not request this change, you can ignore this email and your current email will stay unchanged.</p>
  </div>
`;

const getEmailChangeCooldown = (requestedAt) => {
  if (!requestedAt) return 0;
  const elapsedMs = Date.now() - new Date(requestedAt).getTime();
  const remainingMs = EMAIL_CHANGE_RESEND_SECONDS * 1000 - elapsedMs;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
};


// 1. REGISTER  
const register = async (req, res) => {
    let createdUser = null;
    try {
        const { username, email, password, image } = req.body;

        if (!username || !email || !password) {
            return res.status(400).json({
                message: 'All required fields are necessary'
            });
        }

        const normalizedEmail = normalizeEmail(email);

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
            return res.status(400).json({
                message: 'Please enter a valid email address'
            });
        }

        if (String(password).length < 8) {
            return res.status(400).json({
                message: 'Password must be at least 8 characters'
            });
        }

        const existingUser = await findUserByEmail(normalizedEmail);

        if (existingUser) {
            return res.status(409).json({
                message: 'Email already exists'
            });
        }

        const hashedPassword = await bcrypt.hash(password, 10);

        createdUser = await User.create({
            username: String(username).trim(),
            email: normalizedEmail,
            password: hashedPassword,
            image: image || ''
        });

        // Generate OTP
        const otp = crypto.randomInt(100000, 1000000).toString();

        const hashedOTP = await bcrypt.hash(otp, 10);

        const otpExpiryMinutes = 5;
        const otpExpiry = new Date(Date.now() + otpExpiryMinutes * 60 * 1000);

        await OTP.create({
            userId: createdUser._id,
            otp: hashedOTP,
            otpExpiry
        });

        // Send Email
        await sendEmail({
            to: normalizedEmail,
            subject: 'Email Verification OTP',
            text: `Your OTP is ${otp}. It expires in ${otpExpiryMinutes} minutes.`
        });

        res.status(201).json({
            message: 'Registration successful. OTP sent to email.',
            userId: createdUser._id
        });

    } catch (error) {
        console.error(error);

        // Never leave an unverified account behind if OTP creation/email fails.
        if (createdUser) {
            try {
                await OTP.deleteMany({ userId: createdUser._id });
                await User.findByIdAndDelete(createdUser._id);
            } catch (cleanupError) {
                console.error(cleanupError);
            }
        }

        const emailFailure = /email service is not configured|outbound smtp is blocked|brevo|resend/i.test(error.message || '');

        res.status(emailFailure ? 503 : 500).json({
            message: emailFailure
                ? 'Email service is temporarily unavailable. Please try again later.'
                : 'Registration failed'
        });
    }
};
// 2. VERIFY OTP
const verifyOTP = async (req, res) => {
    try {
        const { userId, otp } = req.body;

        if (!userId || !otp) {
            return res.status(400).json({
                message: 'User ID and OTP are required'
            });
        }

        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({
                message: 'Invalid user ID'
            });
        }

        const user = await User.findById(userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        if (user.isVerified) {
            return res.status(400).json({
                message: 'Email already verified'
            });
        }

        const otpRecord = await OTP.findOne({ userId });

        if (!otpRecord) {
            return res.status(404).json({
                message: 'OTP not found'
            });
        }

        if (otpRecord.otpExpiry <= new Date()) {
            await OTP.deleteOne({ _id: otpRecord._id });

            return res.status(400).json({
                message: 'OTP expired'
            });
        }

        const isMatch = await bcrypt.compare(
            otp,
            otpRecord.otp
        );

        if (!isMatch) {
            return res.status(400).json({
                message: 'Invalid OTP'
            });
        }

        user.isVerified = true;
        await user.save();

        await OTP.deleteOne({ _id: otpRecord._id });

        await ActivityLog.create({
            action: 'USER_REGISTERED',
            description: `${user.username} registered a new account`,
            performedBy: user._id,
            targetId: user._id,
            targetType: 'User'
        });

        res.status(200).json({
            message: 'Email verified successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: 'OTP verification failed'
        });
    }
};


// 3. LOGIN
const login = async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                message: 'Email and password are required'
            });
        }

        const user = await findUserByEmail(normalizeEmail(email));

        if (!user) {
            return res.status(401).json({
                message: 'Invalid email or password'
            });
        }

        if (!user.isVerified) {
            return res.status(403).json({
                message: 'Please verify your email first'
            });
        }

        const isMatch = await bcrypt.compare(
            password,
            user.password
        );

        if (!isMatch) {
            return res.status(401).json({
                message: 'Invalid email or password'
            });
        }



        const token = jwt.sign(
            {
                userId: user._id,
                email: user.email,
                role: user.role
            },
            process.env.JWT_SECRET,
            {
                expiresIn: '1d'
            }
        );



        res.status(200).json({
            message: 'Login successful',
            token
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: 'Login failed'
        });
    }
};
//   { Resend OTP }

const resendOTP = async (req, res) => {
    try {
        const { email } = req.body;

        if (!email || typeof email !== 'string') {
            return res.status(400).json({
                message: 'Email is required'
            });
        }

        const normalizedEmail = email.trim().toLowerCase();

        // Find user
        const user = await findUserByEmail(normalizedEmail);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        // Check verification
        if (user.isVerified) {
            return res.status(400).json({
                message: 'Email already verified'
            });
        }

        // Generate new OTP
        const otp = crypto.randomInt(100000, 1000000).toString();

        const hashedOTP = await bcrypt.hash(otp, 10);

        const otpExpiryMinutes = 5;
        const otpExpiry = new Date(Date.now() + otpExpiryMinutes * 60 * 1000);

        // Update OTP collection
        await OTP.findOneAndUpdate(
            { userId: user._id },
            {
                $set: {
                    otp: hashedOTP,
                    otpExpiry
                }
            },
            {
                upsert: true,
                returnDocument: 'after',
                runValidators: true,
                setDefaultsOnInsert: true
            }
        );

        // Send email
        await sendEmail({
            to: user.email,
            subject: 'Resend OTP Verification',
            text: `Your new OTP is ${otp}. It expires in ${otpExpiryMinutes} minutes.`
        });

        res.status(200).json({
            message: 'New OTP sent successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: error.message
        });
    }
};


// 4. GET PROFILE
const getProfile = async (req, res) => {
    try {
        const user = await User.findById(req.user.userId)
            .select(PUBLIC_USER_EXCLUDE);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        res.status(200).json({
            message: 'Profile fetched successfully',
            user
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: 'Profile fetch failed'
        });
    }
};


// Update Profile (username / profile image / public profile fields / preferences)
const updateProfile = async (req, res) => {
    const uploadedFile = req.file;
    let updateSucceeded = false;

    try {
        const {
            username,
            image,
            nickName,
            gender,
            country,
            language,
            contact,
            preferences
        } = req.body || {};

        const updateData = {};

        if (username !== undefined) {
            if (!String(username).trim()) {
                removeFailedUpload(uploadedFile);
                return res.status(400).json({
                    message: 'Username cannot be empty'
                });
            }
            updateData.username = String(username).trim().slice(0, 80);
        }

        if (uploadedFile) {
            updateData.image = `/uploads/${uploadedFile.filename}`;
        } else if (image !== undefined) {
            updateData.image = String(image).trim();
        }

        const textFields = { nickName, gender, country, language, contact };
        Object.keys(textFields).forEach((field) => {
            if (textFields[field] !== undefined) {
                updateData[field] = String(textFields[field]).trim().slice(0, 100);
            }
        });

        if (preferences !== undefined) {
            if (typeof preferences !== 'object' || preferences === null) {
                removeFailedUpload(uploadedFile);
                return res.status(400).json({
                    message: 'Preferences must be an object'
                });
            }
            if (preferences.offers !== undefined) {
                updateData['preferences.offers'] = Boolean(preferences.offers);
            }
        }

        if (Object.keys(updateData).length === 0) {
            removeFailedUpload(uploadedFile);
            return res.status(400).json({
                message: 'Nothing to update'
            });
        }

        const previousUser = await User.findById(req.user.userId).select('image');

        if (!previousUser) {
            removeFailedUpload(uploadedFile);
            return res.status(404).json({
                message: 'User not found'
            });
        }

        const user = await User.findByIdAndUpdate(
            req.user.userId,
            { $set: updateData },
            { returnDocument: 'after', runValidators: true }
        ).select(PUBLIC_USER_EXCLUDE);

        if (!user) {
            removeFailedUpload(uploadedFile);
            return res.status(404).json({
                message: 'User not found'
            });
        }

        updateSucceeded = true;

        // Remove the replaced local profile image so old uploads do not pile up.
        if (
            updateData.image !== undefined &&
            previousUser.image &&
            previousUser.image !== updateData.image
        ) {
            removeLocalUpload(previousUser.image);
        }

        res.status(200).json({
            success: true,
            message: uploadedFile ? 'Profile image uploaded successfully' : 'Profile updated successfully',
            user
        });

    } catch (error) {
        if (!updateSucceeded) removeFailedUpload(uploadedFile);
        console.error(error);

        res.status(500).json({
            message: 'Profile update failed'
        });
    }
};


// Delete own account (password confirmation required)
const deleteAccount = async (req, res) => {
    try {
        const { password } = req.body;

        if (!password) {
            return res.status(400).json({
                message: 'Password is required to delete your account'
            });
        }

        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        const isMatch = await bcrypt.compare(password, user.password);

        if (!isMatch) {
            return res.status(400).json({
                message: 'Password is incorrect'
            });
        }

        const Order = require('../models/order');
        const Booking = require('../models/booking');
        const Address = require('../models/address');
        const Bid = require('../models/bid');
        const Inspection = require('../models/inspection');
        const Review = require('../models/review');
        const Auction = require('../models/auction');

        const [activeOrders, activeBookings] = await Promise.all([
            Order.countDocuments({
                user: user._id,
                status: { $in: ['pending', 'confirmed', 'processing', 'shipped'] }
            }),
            Booking.countDocuments({
                user: user._id,
                status: { $in: ['pending', 'assigned', 'in-progress'] }
            })
        ]);

        if (activeOrders > 0 || activeBookings > 0) {
            return res.status(409).json({
                message: 'You have active orders or bookings. Please wait until they are completed or cancel them before deleting your account.'
            });
        }

        await Auction.updateMany(
            { highestBidder: user._id, status: 'live' },
            { $set: { highestBidder: null, highestBidAt: null } }
        );

        await Promise.all([
            Order.deleteMany({ user: user._id }),
            Booking.deleteMany({ user: user._id }),
            Address.deleteMany({ user: user._id }),
            Bid.deleteMany({ user: user._id }),
            Inspection.deleteMany({ user: user._id }),
            Review.deleteMany({ user: user._id }),
            OTP.deleteMany({ userId: user._id }),
            User.deleteOne({ _id: user._id })
        ]);

        removeLocalUpload(user.image);

        res.status(200).json({
            success: true,
            message: 'Account deleted successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: 'Account deletion failed'
        });
    }
};


// Change Password (logged-in user)
const changePassword = async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body;

        if (!currentPassword || !newPassword) {
            return res.status(400).json({
                message: 'Current and new password are required'
            });
        }

        if (String(newPassword).length < 8) {
            return res.status(400).json({
                message: 'New password must be at least 8 characters'
            });
        }

        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        const isMatch = await bcrypt.compare(currentPassword, user.password);

        if (!isMatch) {
            return res.status(400).json({
                message: 'Current password is incorrect'
            });
        }

        const isSame = await bcrypt.compare(newPassword, user.password);

        if (isSame) {
            return res.status(400).json({
                message: 'New password must be different from the current password'
            });
        }

        user.password = await bcrypt.hash(newPassword, 10);
        await user.save();

        res.status(200).json({
            message: 'Password updated successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: 'Password update failed'
        });
    }
};


// 5. LOGOUT
const logout = (req, res) => {
    res.status(200).json({
        message: 'Logout successful. Remove your token from client storage.'
    });
};

// Forgot Password
const forgotPassword = async (req, res) => {
    try {
        const { email } = req.body;

        if (!email) {
            return res.status(400).json({
                message: 'Email is required'
            });
        }

        const normalizedEmail = normalizeEmail(email);

        const user = await findUserByEmail(normalizedEmail);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        // Generate OTP
        const otp = crypto.randomInt(100000, 1000000).toString();

        user.resetPasswordOTP = await bcrypt.hash(otp, 10);

        user.resetPasswordOTPExpiry = new Date(
            Date.now() + 5 * 60 * 1000
        );

        await user.save();

        // Send Email
        await sendEmail({
            to: normalizedEmail,
            subject: 'Password Reset OTP',
            text: `Your password reset OTP is ${otp}. It will expire in 5 minutes.`
        });

        res.status(200).json({
            message: 'Password reset OTP sent successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: error.message
        });
    }
};
// Reset Password

const resetPassword = async (req, res) => {
    try {
        const { email, otp, newPassword } = req.body;

        if (!email || !otp || !newPassword) {
            return res.status(400).json({
                message: 'All fields are required'
            });
        }

        const user = await findUserByEmail(normalizeEmail(email));

        if (!user || !user.resetPasswordOTP) {
            return res.status(400).json({
                message: 'Invalid or expired OTP'
            });
        }

        // Check OTP expiry
        if (user.resetPasswordOTPExpiry <= new Date()) {
            return res.status(400).json({
                message: 'OTP expired'
            });
        }

        // Compare hashed OTP
        const isMatch = await bcrypt.compare(
            otp,
            user.resetPasswordOTP
        );

        if (!isMatch) {
            return res.status(400).json({
                message: 'Invalid OTP'
            });
        }

        if (newPassword.length < 8) {
            return res.status(400).json({
                message: 'Password must be at least 8 characters'
            });
        }

        // Hash new password
        user.password = await bcrypt.hash(newPassword, 10);

        // Clear OTP
        user.resetPasswordOTP = null;
        user.resetPasswordOTPExpiry = null;

        await user.save();

        res.status(200).json({
            message: 'Password reset successfully'
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            message: error.message
        });
    }
};

const verifyResetOtp = async (req, res) => {
    try {
        const { email, otp } = req.body;

        if (!email || !otp) {
            return res.status(400).json({
                message: 'Email and OTP are required'
            });
        }

        const user = await findUserByEmail(normalizeEmail(email));

        if (!user || !user.resetPasswordOTP) {
            return res.status(400).json({
                message: 'Invalid or expired OTP'
            });
        }

        if (user.resetPasswordOTPExpiry <= new Date()) {
            return res.status(400).json({
                message: 'OTP expired'
            });
        }

        const isMatch = await bcrypt.compare(
            otp,
            user.resetPasswordOTP
        );

        if (!isMatch) {
            return res.status(400).json({
                message: 'Invalid OTP'
            });
        }

        return res.status(200).json({
            success: true,
            message: 'OTP verified successfully'
        });

    } catch (error) {
        console.error(error);

        return res.status(500).json({
            message: error.message
        });
    }
};

// Request email change (verify current password, send OTP to the new email)
const requestEmailChange = async (req, res) => {
    try {
        const { newEmail, password } = req.body || {};

        if (!newEmail || !password) {
            return res.status(400).json({
                message: 'New email and current password are required'
            });
        }

        const normalizedEmail = normalizeEmail(newEmail);

        if (!EMAIL_PATTERN.test(normalizedEmail)) {
            return res.status(400).json({
                message: 'Please enter a valid email address'
            });
        }

        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        if (normalizeEmail(user.email) === normalizedEmail) {
            return res.status(400).json({
                message: 'New email must be different from your current email'
            });
        }

        const isPasswordMatch = await bcrypt.compare(String(password), user.password);

        if (!isPasswordMatch) {
            return res.status(400).json({
                message: 'Current password is incorrect'
            });
        }

        const existingUser = await findUserByEmail(normalizedEmail);

        if (existingUser && String(existingUser._id) !== String(user._id)) {
            return res.status(409).json({
                message: 'This email is already in use by another account'
            });
        }

        const retryAfterSeconds = getEmailChangeCooldown(user.emailChangeRequestedAt);

        if (retryAfterSeconds > 0) {
            return res.status(429).json({
                message: `Please wait ${retryAfterSeconds} seconds before requesting a new code`,
                retryAfterSeconds
            });
        }

        const previousState = {
            pendingEmail: user.pendingEmail ?? null,
            emailChangeOTP: user.emailChangeOTP ?? null,
            emailChangeOTPExpiry: user.emailChangeOTPExpiry ?? null,
            emailChangeRequestedAt: user.emailChangeRequestedAt ?? null,
            emailChangeOTPAttempts: user.emailChangeOTPAttempts ?? 0
        };

        const otp = generateOtp();
        const hashedOTP = await bcrypt.hash(otp, 10);
        const now = new Date();

        user.pendingEmail = normalizedEmail;
        user.emailChangeOTP = hashedOTP;
        user.emailChangeOTPExpiry = new Date(now.getTime() + EMAIL_CHANGE_OTP_MINUTES * 60 * 1000);
        user.emailChangeRequestedAt = now;
        user.emailChangeOTPAttempts = 0;

        await user.save();

        try {
            await sendEmail({
                to: normalizedEmail,
                subject: 'Verify your new All Desert Appliance email',
                text: buildEmailChangeText(user.username, otp),
                html: buildEmailChangeHtml(user.username, otp)
            });
        } catch (mailError) {
            console.error('Email change OTP send error:', mailError);
            Object.assign(user, previousState);
            await user.save().catch(() => {});
            return res.status(502).json({
                message: 'Verification email could not be sent. Please try again later.'
            });
        }

        return res.status(200).json({
            success: true,
            message: `Verification code sent to ${normalizedEmail}`,
            pendingEmail: normalizedEmail,
            expiresInMinutes: EMAIL_CHANGE_OTP_MINUTES,
            cooldownSeconds: EMAIL_CHANGE_RESEND_SECONDS
        });

    } catch (error) {
        console.error('Request email change error:', error);
        return res.status(500).json({
            message: 'Email change request failed'
        });
    }
};

// Verify OTP and switch the account to the pending email address
const verifyEmailChange = async (req, res) => {
    try {
        const { otp } = req.body || {};
        const trimmedOtp = String(otp || '').trim();

        if (!/^\d{6}$/.test(trimmedOtp)) {
            return res.status(400).json({
                message: 'Please enter a valid 6-digit verification code'
            });
        }

        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        if (!user.pendingEmail || !user.emailChangeOTP || !user.emailChangeOTPExpiry) {
            return res.status(400).json({
                message: 'No pending email change request. Please request a new verification code'
            });
        }

        if (new Date(user.emailChangeOTPExpiry).getTime() <= Date.now()) {
            user.emailChangeOTP = null;
            user.emailChangeOTPExpiry = null;
            user.emailChangeOTPAttempts = 0;
            await user.save();

            return res.status(400).json({
                message: 'Verification code expired. Please request a new code'
            });
        }

        const isMatch = await bcrypt.compare(trimmedOtp, user.emailChangeOTP);

        if (!isMatch) {
            const attempts = (user.emailChangeOTPAttempts || 0) + 1;

            if (attempts >= EMAIL_CHANGE_MAX_ATTEMPTS) {
                user.emailChangeOTP = null;
                user.emailChangeOTPExpiry = null;
                user.emailChangeOTPAttempts = 0;
                await user.save();

                return res.status(400).json({
                    message: 'Too many incorrect attempts. Please request a new verification code'
                });
            }

            user.emailChangeOTPAttempts = attempts;
            await user.save();

            return res.status(400).json({
                message: 'Invalid verification code'
            });
        }

        const normalizedNewEmail = normalizeEmail(user.pendingEmail);
        const existingUser = await findUserByEmail(normalizedNewEmail);

        if (existingUser && String(existingUser._id) !== String(user._id)) {
            user.pendingEmail = null;
            user.emailChangeOTP = null;
            user.emailChangeOTPExpiry = null;
            user.emailChangeRequestedAt = null;
            user.emailChangeOTPAttempts = 0;
            await user.save();

            return res.status(409).json({
                message: 'This email is already in use by another account'
            });
        }

        user.email = normalizedNewEmail;
        user.isVerified = true;
        user.pendingEmail = null;
        user.emailChangeOTP = null;
        user.emailChangeOTPExpiry = null;
        user.emailChangeRequestedAt = null;
        user.emailChangeOTPAttempts = 0;

        await user.save();

        const token = jwt.sign(
            {
                userId: user._id,
                email: user.email,
                role: user.role
            },
            process.env.JWT_SECRET,
            {
                expiresIn: '1d'
            }
        );

        await ActivityLog.create({
            action: 'EMAIL_CHANGED',
            description: `${user.username} changed their account email address`,
            performedBy: user._id,
            targetId: user._id,
            targetType: 'User'
        }).catch((logError) => {
            console.error('Email change activity log error:', logError);
        });

        const userResponse = user.toObject();
        delete userResponse.password;
        delete userResponse.resetPasswordOTP;
        delete userResponse.resetPasswordOTPExpiry;
        delete userResponse.emailChangeOTP;
        delete userResponse.emailChangeOTPExpiry;
        delete userResponse.emailChangeOTPAttempts;

        return res.status(200).json({
            success: true,
            message: 'Email updated successfully',
            user: userResponse,
            token
        });

    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({
                message: 'This email is already in use by another account'
            });
        }

        console.error('Verify email change error:', error);
        return res.status(500).json({
            message: 'Email change verification failed'
        });
    }
};

// Resend the email change OTP to the pending email address
const resendEmailChangeOTP = async (req, res) => {
    try {
        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        if (!user.pendingEmail) {
            return res.status(400).json({
                message: 'No pending email change request. Please start a new email change request'
            });
        }

        const normalizedPendingEmail = normalizeEmail(user.pendingEmail);
        const retryAfterSeconds = getEmailChangeCooldown(user.emailChangeRequestedAt);

        if (retryAfterSeconds > 0) {
            return res.status(429).json({
                message: `Please wait ${retryAfterSeconds} seconds before requesting a new code`,
                retryAfterSeconds
            });
        }

        const existingUser = await findUserByEmail(normalizedPendingEmail);

        if (existingUser && String(existingUser._id) !== String(user._id)) {
            user.pendingEmail = null;
            user.emailChangeOTP = null;
            user.emailChangeOTPExpiry = null;
            user.emailChangeRequestedAt = null;
            user.emailChangeOTPAttempts = 0;
            await user.save();

            return res.status(409).json({
                message: 'This email is already in use by another account'
            });
        }

        const previousState = {
            emailChangeOTP: user.emailChangeOTP ?? null,
            emailChangeOTPExpiry: user.emailChangeOTPExpiry ?? null,
            emailChangeRequestedAt: user.emailChangeRequestedAt ?? null,
            emailChangeOTPAttempts: user.emailChangeOTPAttempts ?? 0
        };

        const otp = generateOtp();
        const hashedOTP = await bcrypt.hash(otp, 10);
        const now = new Date();

        user.emailChangeOTP = hashedOTP;
        user.emailChangeOTPExpiry = new Date(now.getTime() + EMAIL_CHANGE_OTP_MINUTES * 60 * 1000);
        user.emailChangeRequestedAt = now;
        user.emailChangeOTPAttempts = 0;

        await user.save();

        try {
            await sendEmail({
                to: normalizedPendingEmail,
                subject: 'Your new All Desert Appliance verification code',
                text: buildEmailChangeText(user.username, otp),
                html: buildEmailChangeHtml(user.username, otp)
            });
        } catch (mailError) {
            console.error('Email change OTP resend error:', mailError);
            Object.assign(user, previousState);
            await user.save().catch(() => {});
            return res.status(502).json({
                message: 'Verification email could not be sent. Please try again later.'
            });
        }

        return res.status(200).json({
            success: true,
            message: `Verification code resent to ${normalizedPendingEmail}`,
            pendingEmail: normalizedPendingEmail,
            expiresInMinutes: EMAIL_CHANGE_OTP_MINUTES,
            cooldownSeconds: EMAIL_CHANGE_RESEND_SECONDS
        });

    } catch (error) {
        console.error('Resend email change OTP error:', error);
        return res.status(500).json({
            message: 'Could not resend verification code'
        });
    }
};

// Cancel a pending email change request
const cancelEmailChange = async (req, res) => {
    try {
        const user = await User.findById(req.user.userId);

        if (!user) {
            return res.status(404).json({
                message: 'User not found'
            });
        }

        user.pendingEmail = null;
        user.emailChangeOTP = null;
        user.emailChangeOTPExpiry = null;
        user.emailChangeRequestedAt = null;
        user.emailChangeOTPAttempts = 0;

        await user.save();

        return res.status(200).json({
            success: true,
            message: 'Email change request cancelled'
        });

    } catch (error) {
        console.error('Cancel email change error:', error);
        return res.status(500).json({
            message: 'Could not cancel email change request'
        });
    }
};

// Export Controllers
module.exports = {
    register,
    verifyOTP,
    resendOTP,
    login,
    getProfile,
    updateProfile,
    changePassword,
    deleteAccount,
    logout,
    forgotPassword,
    resetPassword,
    verifyResetOtp,
    requestEmailChange,
    verifyEmailChange,
    resendEmailChangeOTP,
    cancelEmailChange
};
