import type {User} from "@_models/user.types"
import type { Env } from "@_src/models/env.types"

const AppDataState = {
    user: null as User | null,
    env: null as Env | null,
    skipTutorial: false,
}

export default AppDataState