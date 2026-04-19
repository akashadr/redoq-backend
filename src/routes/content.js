const express = require('express');
const { PrismaClient } = require('@prisma/client');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
const prisma = new PrismaClient();

const STATUS = { DRAFT: 'DRAFT', PENDING_L1: 'PENDING_L1', PENDING_L2: 'PENDING_L2', APPROVED: 'APPROVED', REJECTED: 'REJECTED' };
const creatorSelect = { select: { id: true, name: true, role: true } };

// Matches top-level content: parentId is explicitly null OR the field is absent (old docs)
const TOP_LEVEL = { OR: [{ parentId: null }, { parentId: { isSet: false } }] };

// GET /api/content/stats — status counts for dashboard
router.get('/stats', authenticate, async (req, res) => {
  try {
    const [draft, pendingL1, pendingL2, approved, rejected, total] = await Promise.all([
      prisma.content.count({ where: { status: STATUS.DRAFT,      ...TOP_LEVEL } }),
      prisma.content.count({ where: { status: STATUS.PENDING_L1, ...TOP_LEVEL } }),
      prisma.content.count({ where: { status: STATUS.PENDING_L2, ...TOP_LEVEL } }),
      prisma.content.count({ where: { status: STATUS.APPROVED,   ...TOP_LEVEL } }),
      prisma.content.count({ where: { status: STATUS.REJECTED,   ...TOP_LEVEL } }),
      prisma.content.count({ where: {                            ...TOP_LEVEL } }),
    ]);
    res.json({ draft, pendingL1, pendingL2, approved, rejected, total });
  } catch (err) {
    console.error('[GET /stats]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/content/audit — recent approval records across all content
router.get('/audit', authenticate, async (req, res) => {
  try {
    const records = await prisma.approvalRecord.findMany({
      include: {
        content: { select: { id: true, title: true, status: true } },
        reviewer: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    res.json(records);
  } catch (err) {
    console.error('[GET /audit]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// GET /api/content/pending — count of items needing current user's action
router.get('/pending', authenticate, async (req, res) => {
  const { role, id: userId } = req.user;
  try {
    let count = 0;
    if (role === 'REVIEWER_1') count = await prisma.content.count({ where: { status: STATUS.PENDING_L1, ...TOP_LEVEL } });
    else if (role === 'REVIEWER_2') count = await prisma.content.count({ where: { status: STATUS.PENDING_L2, ...TOP_LEVEL } });
    else if (role === 'CREATOR') count = await prisma.content.count({ where: { status: STATUS.REJECTED, creatorId: userId, ...TOP_LEVEL } });
    else if (role === 'ADMIN') {
      const [l1, l2] = await Promise.all([
        prisma.content.count({ where: { status: STATUS.PENDING_L1, ...TOP_LEVEL } }),
        prisma.content.count({ where: { status: STATUS.PENDING_L2, ...TOP_LEVEL } }),
      ]);
      count = l1 + l2;
    }
    res.json({ count });
  } catch (err) {
    res.status(500).json({ count: 0 });
  }
});

// GET /api/content — top-level content with optional status filter + search
router.get('/', authenticate, async (req, res) => {
  try {
    const { status, search } = req.query;
    const where = {
      ...TOP_LEVEL,
      ...(status ? { status } : {}),
      ...(search?.trim() ? { title: { contains: search.trim(), mode: 'insensitive' } } : {}),
    };
    const contents = await prisma.content.findMany({
      where,
      include: { creator: creatorSelect },
      orderBy: { updatedAt: 'desc' },
    });
    res.json(contents);
  } catch (err) {
    console.error('[GET /content]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content
router.post('/', authenticate, async (req, res) => {
  const { role } = req.user;
  if (role !== 'CREATOR' && role !== 'ADMIN') return res.status(403).json({ error: 'Only creators and admins can create content' });
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return res.status(400).json({ error: 'Title and body are required' });
  try {
    const content = await prisma.content.create({
      data: { title: title.trim(), body: body.trim(), creatorId: req.user.id, parentId: null },
      include: { creator: creatorSelect },
    });
    res.status(201).json(content);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/content/:id
router.get('/:id', authenticate, async (req, res) => {
  try {
    const content = await prisma.content.findUnique({
      where: { id: req.params.id },
      include: {
        creator: creatorSelect,
        parent: { select: { id: true, title: true, status: true } },
        subItems: { include: { creator: creatorSelect }, orderBy: { createdAt: 'asc' } },
        approvalRecords: {
          include: { reviewer: { select: { id: true, name: true, role: true } } },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    res.json(content);
  } catch (err) {
    console.error('[GET /content/:id]', err.message);
    res.status(500).json({ error: err.message });
  }
});

// PUT /api/content/:id
router.put('/:id', authenticate, async (req, res) => {
  const { role, id: userId } = req.user;
  if (role !== 'CREATOR' && role !== 'ADMIN') return res.status(403).json({ error: 'Only creators and admins can edit content' });
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return res.status(400).json({ error: 'Title and body are required' });
  try {
    const content = await prisma.content.findUnique({ where: { id: req.params.id } });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    if (content.status !== STATUS.DRAFT && content.status !== STATUS.REJECTED)
      return res.status(400).json({ error: 'Only DRAFT or REJECTED content can be edited' });
    if (content.creatorId !== userId && role !== 'ADMIN')
      return res.status(403).json({ error: 'You can only edit your own content' });
    const updated = await prisma.content.update({
      where: { id: content.id },
      data: { title: title.trim(), body: body.trim() },
      include: { creator: creatorSelect },
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/sub-items
router.post('/:id/sub-items', authenticate, async (req, res) => {
  const { role } = req.user;
  if (role !== 'CREATOR' && role !== 'ADMIN') return res.status(403).json({ error: 'Only creators and admins can add sub-content' });
  const { title, body } = req.body;
  if (!title?.trim() || !body?.trim()) return res.status(400).json({ error: 'Title and body are required' });
  try {
    const parent = await prisma.content.findUnique({ where: { id: req.params.id } });
    if (!parent) return res.status(404).json({ error: 'Parent content not found' });
    if (parent.status === STATUS.APPROVED) return res.status(400).json({ error: 'Cannot add sub-items to fully approved content' });
    const sub = await prisma.content.create({
      data: { title: title.trim(), body: body.trim(), creatorId: req.user.id, parentId: parent.id },
      include: { creator: creatorSelect },
    });
    res.status(201).json(sub);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/submit
router.post('/:id/submit', authenticate, async (req, res) => {
  const { role, id: userId } = req.user;
  if (role !== 'CREATOR' && role !== 'ADMIN') return res.status(403).json({ error: 'Only creators and admins can submit content' });
  try {
    const content = await prisma.content.findUnique({ where: { id: req.params.id } });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    if (content.status !== STATUS.DRAFT && content.status !== STATUS.REJECTED)
      return res.status(400).json({ error: 'Only DRAFT or REJECTED content can be submitted' });
    if (content.creatorId !== userId && role !== 'ADMIN')
      return res.status(403).json({ error: 'You can only submit your own content' });
    const newVersion = content.status === STATUS.REJECTED ? content.version + 1 : content.version;
    const updated = await prisma.content.update({
      where: { id: content.id },
      data: { status: STATUS.PENDING_L1, version: newVersion },
      include: { creator: creatorSelect },
    });
    await prisma.approvalRecord.create({
      data: { contentId: content.id, reviewerId: userId, stage: 0, action: 'SUBMITTED', version: newVersion },
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/approve
router.post('/:id/approve', authenticate, async (req, res) => {
  const { role, id: userId } = req.user;
  const { comment } = req.body;
  try {
    const content = await prisma.content.findUnique({ where: { id: req.params.id } });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    let stage, nextStatus;
    if (content.status === STATUS.PENDING_L1) {
      if (role !== 'REVIEWER_1' && role !== 'ADMIN') return res.status(403).json({ error: 'Stage 1 approval requires REVIEWER_1 or ADMIN role' });
      stage = 1; nextStatus = STATUS.PENDING_L2;
    } else if (content.status === STATUS.PENDING_L2) {
      if (role !== 'REVIEWER_2' && role !== 'ADMIN') return res.status(403).json({ error: 'Stage 2 approval requires REVIEWER_2 or ADMIN role' });
      stage = 2; nextStatus = STATUS.APPROVED;
    } else {
      return res.status(400).json({ error: `Cannot approve content with status: ${content.status}` });
    }
    // Block final approval if any sub-items are not yet fully approved
    if (nextStatus === STATUS.APPROVED) {
      const subItems = await prisma.content.findMany({ where: { parentId: content.id } });
      const unapproved = subItems.filter(s => s.status !== STATUS.APPROVED);
      if (unapproved.length > 0) {
        return res.status(400).json({
          error: `${unapproved.length} sub-item(s) must be approved before this content can be fully approved`,
        });
      }
    }
    const updated = await prisma.content.update({
      where: { id: content.id },
      data: { status: nextStatus },
      include: { creator: creatorSelect },
    });
    await prisma.approvalRecord.create({
      data: { contentId: content.id, reviewerId: userId, stage, action: 'APPROVED', comment: comment || null, version: content.version },
    });
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/content/:id/reject
router.post('/:id/reject', authenticate, async (req, res) => {
  const { role, id: userId } = req.user;
  const { comment } = req.body;
  try {
    const content = await prisma.content.findUnique({ where: { id: req.params.id } });
    if (!content) return res.status(404).json({ error: 'Content not found' });
    let stage;
    if (content.status === STATUS.PENDING_L1) {
      if (role !== 'REVIEWER_1' && role !== 'ADMIN') return res.status(403).json({ error: 'Stage 1 review requires REVIEWER_1 or ADMIN role' });
      stage = 1;
    } else if (content.status === STATUS.PENDING_L2) {
      if (role !== 'REVIEWER_2' && role !== 'ADMIN') return res.status(403).json({ error: 'Stage 2 review requires REVIEWER_2 or ADMIN role' });
      stage = 2;
    } else {
      return res.status(400).json({ error: `Cannot reject content with status: ${content.status}` });
    }
    const updated = await prisma.content.update({
      where: { id: content.id },
      data: { status: STATUS.REJECTED },
      include: { creator: creatorSelect },
    });
    await prisma.approvalRecord.create({
      data: { contentId: content.id, reviewerId: userId, stage, action: 'REJECTED', comment: comment || null, version: content.version },
    });
    // Cascade: if this is a sub-item, reject the parent too
    if (content.parentId) {
      const parent = await prisma.content.findUnique({ where: { id: content.parentId } });
      if (parent && parent.status !== STATUS.REJECTED && parent.status !== STATUS.APPROVED) {
        await prisma.content.update({ where: { id: parent.id }, data: { status: STATUS.REJECTED } });
        await prisma.approvalRecord.create({
          data: {
            contentId: parent.id,
            reviewerId: userId,
            stage,
            action: 'REJECTED',
            comment: `Auto-rejected: sub-item "${content.title}" was rejected`,
            version: parent.version,
          },
        });
      }
    }
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
