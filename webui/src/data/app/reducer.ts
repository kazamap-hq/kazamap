
import type { UpdateUser, User } from "@_src/models/user.types"
import AppDataState from "./state"
import _ from "ansuko";
import type { Env } from "@_src/models/env.types";

export type Action =
    | { type: "SetUser"; value: User | null }
    | { type: "SetEnv"; value: Env | null }
    | { type: "SetSkipTutorial"; value: boolean }
    | { type: "UpdateUser"; value: UpdateUser }
;

// Keyed per build; when the build changes, entries of the previous builds are removed (AppDataProvider).
export const STORAGE_KEY = `kazamap:app_data:${import.meta.env.VITE_KAZAMAP_BUILD_ID || "dev"}`
export const STORAGE_PATTERN = "^kazamap:app_data:"

/** Reducer for the app-wide state. Every handled action also saves the state (without user) to localStorage. */
const AppDataReducer = (state:typeof AppDataState, action:Action):typeof AppDataState => {

    switch (action.type) {
        case "SetUser":
            state = { ...state, user: action.value }
            break
        case "SetEnv":
            state = { ...state, env: action.value }
            break
        case "SetSkipTutorial":
            state = { ...state, skipTutorial: action.value }
            break
        case "UpdateUser":
            // Not created while signed out (a guest auth/me would otherwise create a user and skip the sign-in screen).
            // Overwritten by the new value (undefined fields keep the current value).
            if (!state.user) { return state }
            state = { ...state, user: _.merge({}, state.user, action.value) }
            break
        default:
            return state
    }

    localStorage.setItem(STORAGE_KEY, _.jsonStringify({
        ...state,
        // Not persisted
        user: null,
    })!)

    return state
}

export default AppDataReducer