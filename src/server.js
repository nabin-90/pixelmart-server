import express from "express";
import cors from "cors";
import "dotenv/config";

const app = express();

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.send("PixelMart Server is running!");
});

const PORT = process.env.PORT || 8000;

app.listen(PORT, () => {
  console.log(`PixelMart server running on port ${PORT}`);
});