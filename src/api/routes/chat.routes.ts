import { Router } from 'express';
import { ChatController } from '../controllers/chat.controller';

const router = Router();

router.post('/chat/completions', ChatController.createCompletion);
router.get('/models', ChatController.getModels);

export default router;
