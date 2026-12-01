import app from "../server/index.js";

// Vercel maps this file to /api/meal-search and invokes the Express app as a
// Node.js serverless function. Express then runs the "Search for a meal" route.
export default function mealSearch(request, response) {
  return app(request, response);
}