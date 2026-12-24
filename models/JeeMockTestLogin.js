const mongoose = require('mongoose');

const INDIAN_MOBILE_REGEX = /^[6-9]\d{9}$/;

const schema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 100 },
    mobileNumber: { type: String, required: true, trim: true, match: INDIAN_MOBILE_REGEX, index: true },
    otpVerified: { type: Boolean, default: false, index: true },
    otpSentAt: { type: Date, default: Date.now },
    verifiedAt: { type: Date, default: null },
    utm_source: { type: String, trim: true, maxlength: 200, default: '' },
    utm_medium: { type: String, trim: true, maxlength: 200, default: '' },
    utm_campaign: { type: String, trim: true, maxlength: 200, default: '' },
    utm_content: { type: String, trim: true, maxlength: 200, default: '' },
  },
  { timestamps: true }
);

schema.index({ createdAt: -1 });
schema.index({ mobileNumber: 1, createdAt: -1 });

module.exports = mongoose.model('JeeMockTestLogin', schema);
