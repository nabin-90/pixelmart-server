import * as recommendations from "../services/ai-recommendations.service.js";

// Public AI product recommendations (no auth — consistent with
// public marketplace browsing). The Gemini call always happens
// server-side; the client only sends the natural-language message.

export async function createRecommendations(req, res, next) {
  try {
    const data = await recommendations.getAiRecommendations(req.body);
    res.status(200).json({
      success: true,
      message: "AI recommendations fetched successfully",
      data,
    });
  } catch (err) {
    next(err);
  }
}
