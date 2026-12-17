const express = require('express');
const router = express.Router();

const {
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
} = require('../controller/authController');

const authMiddleware = require('../utils/authMiddleware');
const upload = require('../config/multer');

const uploadProfileImage = (req, res, next) => {
    upload.single('image')(req, res, (error) => {
        if (!error) return next();

        let message = 'Profile image upload failed';
        if (error.code === 'LIMIT_FILE_SIZE') {
            message = 'Image size must be 4MB or less';
        } else if (/only image files/i.test(error.message || '')) {
            message = 'Only JPG, PNG or WEBP images are allowed';
        } else if (error.message) {
            message = error.message;
        }

        return res.status(400).json({
            success: false,
            message
        });
    });
};

// Authentication Routes
router.post('/register', register);

router.post('/verify-otp', verifyOTP);

router.post('/resend-otp', resendOTP);

router.post('/login', login);

router.get('/profile', authMiddleware, getProfile);

router.put('/profile', authMiddleware, uploadProfileImage, updateProfile);

router.delete('/account', authMiddleware, deleteAccount);

router.put('/change-password', authMiddleware, changePassword);

router.post('/logout', logout);

router.post('/forgot-password', forgotPassword);

router.post('/reset-password', resetPassword);

router.post('/verify-reset-otp', verifyResetOtp);

// Email change (authenticated, verified via OTP on the new email)
router.post('/change-email/request', authMiddleware, requestEmailChange);

router.post('/change-email/verify', authMiddleware, verifyEmailChange);

router.post('/change-email/resend', authMiddleware, resendEmailChangeOTP);

router.post('/change-email/cancel', authMiddleware, cancelEmailChange);

module.exports = router;
