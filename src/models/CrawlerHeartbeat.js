const mongoose = require('mongoose');

const crawlerHeartbeatSchema = new mongoose.Schema({
  source: { type: String, required: true, unique: true, trim: true, maxlength: 32 },
  status: {
    type: String,
    enum: ['starting', 'ok', 'alive', 'fetch_failed', 'upload_failed'],
    required: true
  },
  detail: { type: String, trim: true, maxlength: 300 },
  version: { type: String, trim: true, maxlength: 32 },
  last_heartbeat_at: { type: Date, required: true, index: true },
  last_success_at: { type: Date }
}, { timestamps: true });

module.exports = mongoose.model('CrawlerHeartbeat', crawlerHeartbeatSchema);
