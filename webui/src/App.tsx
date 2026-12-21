import { CssBaseline } from '@mui/material'
import { AppDataProvider } from './data/app'
import { ThemeProvider } from './data/theme'
import { LocaleProvider } from './locales'
import AppView from './views/app'
import { DialogProvider } from '@_components/dialog'
import { ComposeProvider } from '@_components/composeProvider'
import { QueryProvider } from './data/query'
import BuildMismatchNotice from '@_components/build_mismatch'
import { GridProvider } from '@_components/grid'

const App = () => {

  return (
    <LocaleProvider>
      <ThemeProvider>
        {/* Sync the html color-scheme with the theme mode (so the scrollbar track does not glow white in dark mode). */}
        <CssBaseline enableColorScheme />
        <ComposeProvider providers={[GridProvider, QueryProvider, DialogProvider, AppDataProvider]}>
          <AppView />
          <BuildMismatchNotice />
        </ComposeProvider>
      </ThemeProvider>
    </LocaleProvider>
  )

}

export default App