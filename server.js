const express = require('express');
const TelegramBot = require('node-telegram-bot-api');
const cors = require('cors');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Expo } = require('expo-server-sdk');
require('dotenv').config();

const app = express();
const expo = new Expo();

app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/arab-news-v2';
const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

mongoose.connect(MONGODB_URI, {
  useNewUrlParser: true,
  useUnifiedTopology: true
})
.then(() => console.log('✅ MongoDB connected successfully'))
.catch(err => console.error('❌ MongoDB connection error:', err));

// Schemas
const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  password: { type: String }, // רק למנהל - לא required
  isAdmin: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now },
  lastActive: { type: Date, default: Date.now },
  pushToken: String,
  platform: { type: String, enum: ['ios', 'android'] }
});

const postSchema = new mongoose.Schema({
  telegramMessageId: { type: Number, unique: true },
  content: { type: String, required: true },
  images: [String],
  videos: [String],
  timestamp: { type: Date, default: Date.now },
  likes: { type: Number, default: 0 },
  shares: { type: Number, default: 0 },
  views: { type: Number, default: 0 },
  viewsPerHour: [{ hour: Date, count: Number }],
  comments: [{
    _id: { type: mongoose.Schema.Types.ObjectId, auto: true },
    user: String,
    text: String,
    timestamp: { type: Date, default: Date.now }
  }],
  isReply: { type: Boolean, default: false },
  replyTo: {
    content: String,
    timestamp: Date
  },
  tags: [String]
});

const advertisementSchema = new mongoose.Schema({
  type: { type: String, enum: ['fullscreen', 'between-posts'], required: true },
  content: { type: String, required: true },
  image: String,
  video: String,
  duration: { type: Number, default: 5 }, // seconds
  schedule: {
    startDate: Date,
    endDate: Date,
    startTime: String, // HH:MM
    endTime: String, // HH:MM
    daysOfWeek: [Number] // 0-6
  },
  frequency: { type: Number, default: 5 }, // show every X posts
  active: { type: Boolean, default: true },
  clicks: { type: Number, default: 0 },
  views: { type: Number, default: 0 }
});

const settingsSchema = new mongoose.Schema({
  key: { type: String, unique: true },
  value: mongoose.Schema.Types.Mixed,
  updatedAt: { type: Date, default: Date.now }
});

const supportMessageSchema = new mongoose.Schema({
  user: { type: String, required: true },
  message: { type: String, required: true },
  timestamp: { type: Date, default: Date.now },
  read: { type: Boolean, default: false },
  response: String,
  respondedAt: Date
});

const analyticsSchema = new mongoose.Schema({
  date: { type: Date, required: true },
  hour: { type: Number, required: true },
  activeUsers: { type: Number, default: 0 },
  newUsers: { type: Number, default: 0 },
  postViews: { type: Number, default: 0 },
  comments: { type: Number, default: 0 },
  likes: { type: Number, default: 0 },
  shares: { type: Number, default: 0 }
});

analyticsSchema.index({ date: 1, hour: 1 }, { unique: true });

const User = mongoose.model('User', userSchema);
const Post = mongoose.model('Post', postSchema);
const Advertisement = mongoose.model('Advertisement', advertisementSchema);
const Settings = mongoose.model('Settings', settingsSchema);
const SupportMessage = mongoose.model('SupportMessage', supportMessageSchema);
const Analytics = mongoose.model('Analytics', analyticsSchema);

// Middleware
const authMiddleware = async (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({ error: 'No token provided' });
    }
    
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = await User.findById(decoded.userId);
    
    if (!req.user) {
      return res.status(401).json({ error: 'Invalid token' });
    }
    
    next();
  } catch (error) {
    res.status(401).json({ error: 'Invalid token' });
  }
};

const adminMiddleware = async (req, res, next) => {
  if (!req.user || !req.user.isAdmin) {
    return res.status(403).json({ error: 'Admin access required' });
  }
  next();
};

// Telegram Bot
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID;

if (!TELEGRAM_BOT_TOKEN) {
  console.error('❌ Missing TELEGRAM_BOT_TOKEN in .env file');
  process.exit(1);
}

const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });

async function downloadTelegramFile(fileId) {
  try {
    const file = await bot.getFile(fileId);
    return `https://api.telegram.org/file/bot${TELEGRAM_BOT_TOKEN}/${file.file_path}`;
  } catch (error) {
    console.error('❌ Error downloading file:', error);
    return null;
  }
}

async function sendPushNotifications(title, body, data = {}) {
  try {
    const users = await User.find({ pushToken: { $exists: true, $ne: null } });
    
    if (users.length === 0) return;
    
    const messages = users
      .filter(u => Expo.isExpoPushToken(u.pushToken))
      .map(u => ({
        to: u.pushToken,
        sound: 'default',
        title,
        body,
        data,
        priority: 'high',
        badge: 1
      }));
    
    const chunks = expo.chunkPushNotifications(messages);
    
    for (let chunk of chunks) {
      try {
        await expo.sendPushNotificationsAsync(chunk);
      } catch (error) {
        console.error('❌ Error sending notifications:', error);
      }
    }
    
    console.log(`✅ Sent ${messages.length} notifications`);
  } catch (error) {
    console.error('❌ Error in sendPushNotifications:', error);
  }
}

// Track analytics
async function trackAnalytics(type, data = {}) {
  try {
    const now = new Date();
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const hour = now.getHours();
    
    const analytics = await Analytics.findOneAndUpdate(
      { date, hour },
      { $inc: { [type]: 1 } },
      { upsert: true, new: true }
    );
  } catch (error) {
    console.error('❌ Analytics error:', error);
  }
}

bot.on('message', async (msg) => {
  try {
    console.log('📨 New message:', msg.message_id);
    
    const existingPost = await Post.findOne({ telegramMessageId: msg.message_id });
    if (existingPost) return;
    
    const content = msg.text || msg.caption || '';
    if (!content || content.trim() === '') return;
    
    const post = new Post({
      telegramMessageId: msg.message_id,
      content,
      images: [],
      videos: [],
      timestamp: new Date(msg.date * 1000)
    });
    
    // Handle reply
    if (msg.reply_to_message) {
      post.isReply = true;
      post.replyTo = {
        content: msg.reply_to_message.text || msg.reply_to_message.caption || '',
        timestamp: new Date(msg.reply_to_message.date * 1000)
      };
    }
    
    if (msg.photo && msg.photo.length > 0) {
      const photo = msg.photo[msg.photo.length - 1];
      const fileUrl = await downloadTelegramFile(photo.file_id);
      if (fileUrl) post.images.push(fileUrl);
    }
    
    if (msg.video) {
      const fileUrl = await downloadTelegramFile(msg.video.file_id);
      if (fileUrl) post.videos.push(fileUrl);
    }
    
    if (msg.document && msg.document.mime_type) {
      if (msg.document.mime_type.startsWith('image/')) {
        const fileUrl = await downloadTelegramFile(msg.document.file_id);
        if (fileUrl) post.images.push(fileUrl);
      } else if (msg.document.mime_type.startsWith('video/')) {
        const fileUrl = await downloadTelegramFile(msg.document.file_id);
        if (fileUrl) post.videos.push(fileUrl);
      }
    }
    
    await post.save();
    console.log(`✅ Post saved: ${post._id}`);
    
    await sendPushNotifications(
      '🔴 מבזק חדש!',
      content.substring(0, 100) + (content.length > 100 ? '...' : ''),
      { postId: post._id.toString(), type: 'breaking' }
    );
    
  } catch (error) {
    console.error('❌ Error:', error);
  }
});

bot.on('edited_message', async (msg) => {
  try {
    const content = msg.text || msg.caption || '';
    await Post.findOneAndUpdate(
      { telegramMessageId: msg.message_id },
      { content }
    );
    console.log('✅ Post updated');
  } catch (error) {
    console.error('❌ Error updating post:', error);
  }
});

// API Routes

// Auth
app.post('/api/auth/register', async (req, res) => {
  try {
    const { username } = req.body;
    
    if (!username || username.trim().length < 2) {
      return res.status(400).json({ error: 'Invalid username' });
    }
    
    const existing = await User.findOne({ username: username.trim() });
    if (existing) {
      return res.status(400).json({ error: 'Username already exists' });
    }
    
    const user = new User({
      username: username.trim(),
      isAdmin: false
    });
    
    await user.save();
    await trackAnalytics('newUsers');
    
    const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: '365d' });
    
    res.json({
      token,
      user: {
        id: user._id,
        username: user.username,
        isAdmin: user.isAdmin
      }
    });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    
    const user = await User.findOne({ username });
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }
    
    // Admin login requires password
    if (user.isAdmin) {
      if (!password || !bcrypt.compareSync(password, user.password)) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
    }
    
    user.lastActive = new Date();
    await user.save();
    
    const token = jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: '365d' });
    
    res.json({
      token,
      user: {
        id: user._id,
        username: user.username,
        isAdmin: user.isAdmin
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/auth/push-token', authMiddleware, async (req, res) => {
  try {
    const { pushToken, platform } = req.body;
    
    req.user.pushToken = pushToken;
    req.user.platform = platform;
    await req.user.save();
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Posts
app.get('/api/posts', authMiddleware, async (req, res) => {
  try {
    const { limit = 50, skip = 0 } = req.query;
    
    // Check if app is locked
    const appLock = await Settings.findOne({ key: 'appLock' });
    if (appLock && appLock.value.active && !req.user.isAdmin) {
      const now = new Date();
      if (now < new Date(appLock.value.until)) {
        return res.json({ 
          posts: [], 
          total: 0, 
          locked: true, 
          message: appLock.value.message || 'האפליקציה נעולה כרגע'
        });
      }
    }
    
    const posts = await Post.find()
      .sort({ timestamp: -1 })
      .limit(parseInt(limit))
      .skip(parseInt(skip));
    
    const total = await Post.countDocuments();
    
    // Get active advertisements
    const ads = await Advertisement.find({ active: true, type: 'between-posts' });
    
    req.user.lastActive = new Date();
    await req.user.save();
    await trackAnalytics('activeUsers');
    
    res.json({ posts, total, advertisements: ads });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/posts/:id', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findById(req.params.id);
    if (!post) {
      return res.status(404).json({ error: 'Post not found' });
    }
    
    // Track view
    post.views += 1;
    
    const now = new Date();
    const currentHour = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours());
    
    const hourIndex = post.viewsPerHour.findIndex(v => 
      v.hour.getTime() === currentHour.getTime()
    );
    
    if (hourIndex >= 0) {
      post.viewsPerHour[hourIndex].count += 1;
    } else {
      post.viewsPerHour.push({ hour: currentHour, count: 1 });
    }
    
    await post.save();
    await trackAnalytics('postViews');
    
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/posts/:id/like', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { $inc: { likes: 1 } },
      { new: true }
    );
    await trackAnalytics('likes');
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/posts/:id/unlike', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { $inc: { likes: -1 } },
      { new: true }
    );
    if (post.likes < 0) {
      post.likes = 0;
      await post.save();
    }
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/posts/:id/share', authMiddleware, async (req, res) => {
  try {
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { $inc: { shares: 1 } },
      { new: true }
    );
    await trackAnalytics('shares');
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/posts/:id/comment', authMiddleware, async (req, res) => {
  try {
    // Check if comments are locked
    const commentsLock = await Settings.findOne({ key: 'commentsLock' });
    if (commentsLock && commentsLock.value.active && !req.user.isAdmin) {
      const now = new Date();
      if (now < new Date(commentsLock.value.until)) {
        return res.status(403).json({ 
          error: 'התגובות נעולות כרגע',
          message: commentsLock.value.message 
        });
      }
    }
    
    const { text } = req.body;
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { 
        $push: { 
          comments: { 
            user: req.user.username, 
            text, 
            timestamp: new Date() 
          } 
        } 
      },
      { new: true }
    );
    await trackAnalytics('comments');
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/posts/:postId/comment/:commentId', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const post = await Post.findByIdAndUpdate(
      req.params.postId,
      { $pull: { comments: { _id: req.params.commentId } } },
      { new: true }
    );
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/posts/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { content } = req.body;
    const post = await Post.findByIdAndUpdate(
      req.params.id,
      { content },
      { new: true }
    );
    res.json(post);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/posts/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    await Post.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Support
app.post('/api/support', authMiddleware, async (req, res) => {
  try {
    const { message } = req.body;
    const support = new SupportMessage({
      user: req.user.username,
      message,
      timestamp: new Date()
    });
    await support.save();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/support', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const messages = await SupportMessage.find().sort({ timestamp: -1 });
    res.json(messages);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/support/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { response, read } = req.body;
    const message = await SupportMessage.findByIdAndUpdate(
      req.params.id,
      { response, read, respondedAt: new Date() },
      { new: true }
    );
    res.json(message);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin - Advertisements
app.post('/api/admin/advertisements', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ad = new Advertisement(req.body);
    await ad.save();
    res.json(ad);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/advertisements', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ads = await Advertisement.find().sort({ createdAt: -1 });
    res.json(ads);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/admin/advertisements/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const ad = await Advertisement.findByIdAndUpdate(
      req.params.id,
      req.body,
      { new: true }
    );
    res.json(ad);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.delete('/api/admin/advertisements/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    await Advertisement.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/advertisements/fullscreen', authMiddleware, async (req, res) => {
  try {
    const now = new Date();
    const currentDay = now.getDay();
    const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
    
    const ads = await Advertisement.find({
      active: true,
      type: 'fullscreen',
      'schedule.startDate': { $lte: now },
      'schedule.endDate': { $gte: now }
    });
    
    const validAds = ads.filter(ad => {
      if (ad.schedule.daysOfWeek && ad.schedule.daysOfWeek.length > 0) {
        if (!ad.schedule.daysOfWeek.includes(currentDay)) return false;
      }
      if (ad.schedule.startTime && ad.schedule.endTime) {
        if (currentTime < ad.schedule.startTime || currentTime > ad.schedule.endTime) {
          return false;
        }
      }
      return true;
    });
    
    if (validAds.length > 0) {
      const ad = validAds[Math.floor(Math.random() * validAds.length)];
      ad.views += 1;
      await ad.save();
      res.json(ad);
    } else {
      res.json(null);
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin - Settings
app.post('/api/admin/settings', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { key, value } = req.body;
    const setting = await Settings.findOneAndUpdate(
      { key },
      { key, value, updatedAt: new Date() },
      { upsert: true, new: true }
    );
    res.json(setting);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/settings/:key', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const setting = await Settings.findOne({ key: req.params.key });
    res.json(setting || { key: req.params.key, value: null });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Admin - Analytics
app.get('/api/admin/analytics', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const { days = 7 } = req.query;
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - parseInt(days));
    startDate.setHours(0, 0, 0, 0);
    
    const analytics = await Analytics.find({
      date: { $gte: startDate }
    }).sort({ date: 1, hour: 1 });
    
    const totalUsers = await User.countDocuments();
    const totalPosts = await Post.countDocuments();
    const totalViews = await Post.aggregate([
      { $group: { _id: null, total: { $sum: '$views' } } }
    ]);
    
    const activeToday = await User.countDocuments({
      lastActive: { $gte: new Date(new Date().setHours(0, 0, 0, 0)) }
    });
    
    res.json({
      analytics,
      summary: {
        totalUsers,
        totalPosts,
        totalViews: totalViews[0]?.total || 0,
        activeToday
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/admin/posts/analytics', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const posts = await Post.find()
      .select('content timestamp views likes shares comments viewsPerHour')
      .sort({ timestamp: -1 })
      .limit(100);
    
    res.json(posts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({
    status: 'OK',
    timestamp: new Date(),
    telegram: bot.isPolling() ? 'connected' : 'disconnected',
    mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
  });
});

// Create admin user (run once)
async function createAdminUser() {
  try {
    const adminUsername = process.env.ADMIN_USERNAME || 'admin';
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
    
    const existing = await User.findOne({ username: adminUsername });
    if (existing) {
      console.log('✅ Admin user already exists');
      return;
    }
    
    const hashedPassword = bcrypt.hashSync(adminPassword, 10);
    const admin = new User({
      username: adminUsername,
      password: hashedPassword,
      isAdmin: true
    });
    
    await admin.save();
    console.log(`✅ Admin user created: ${adminUsername}`);
  } catch (error) {
    console.error('❌ Error creating admin:', error);
  }
}

const PORT = process.env.PORT || 3001;

app.listen(PORT, '0.0.0.0', async () => {
  await createAdminUser();
  
  console.log('\n========================================');
  console.log(`🚀 Server running on port ${PORT}`);
  console.log(`📱 Telegram bot active`);
  console.log(`📢 Channel ID: ${TELEGRAM_CHANNEL_ID}`);
  console.log('========================================\n');
  console.log(`💡 Access server at: http://localhost:${PORT}`);
  console.log(`💡 Health check: http://localhost:${PORT}/api/health`);
  console.log('\n✅ Ready!\n');
});
