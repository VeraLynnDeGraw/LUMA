/** Ported from reference/luma-design.html. Colours and chat are per project. */
export interface ProjectColors {
  bg: string;
  panel: string;
  accent: string;
  glow: string;
}

export interface ChatEntry {
  role: 'user' | 'assistant';
  content: string;
}

/** The persisted/exported project shape: exactly what the reference stores. */
export interface Project {
  name: string;
  colors: ProjectColors;
  chat: ChatEntry[];
}

/** In-memory project: the persisted shape plus a stable key (never saved/exported). */
export interface InternalProject extends Project {
  key: string;
  /** MongoDB id once synced with /api/projects; absent when only local. */
  mongoId?: string;
}

/** A generated image record from /api/generate (MongoDB `generations`). */
export interface Generation {
  id: string;
  projectId: string;
  mode: string;
  positivePrompt: string;
  negativePrompt: string;
  width: number;
  height: number;
  seed: number;
  filename: string;
  imageUrl: string;
  comfyPromptId: string | null;
  createdAt: string;
}
