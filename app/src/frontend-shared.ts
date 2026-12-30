/**
 * Re-export shim for the SHARED platform-neutral layer. The app imports the
 * SPA's own files (../../frontend/src/{api,auth,types,markdown}.ts) through
 * Metro's watchFolders — no mirrored copy; any contract/API change picked up
 * by the web build is picked up here too. See docs/app-design.md §
 * "Shared vs copied" and metro.config.js.
 */

export {
  ApiError,
  RecipeTimeoutError,
  getImageUploadUrl,
  createRecipe,
  getRecipeManifest,
  getRecipe,
  deleteRecipe,
  markRecipeMade,
  uploadImage,
  createRecipeFromPhotos,
  waitForRecipe,
  semanticSearchRecipes,
  patchRecipe,
  sendChatTurn,
} from '../../frontend/src/api';

export {
  isAuthConfigured,
  configureAuth,
  getAccessToken,
  signOut,
  NotAuthenticatedError,
  NotConfiguredError,
} from '../../frontend/src/auth';

export { docToMarkdown } from '../../frontend/src/markdown';

export type {
  ChatMessage,
  ChatResponseBody,
  ManifestResponse,
  RecipeDetail,
  RecipeDoc,
  RecipeManifestEntry,
  RecipeStatus,
} from '../../frontend/src/types';
