import { IconButton, Stack, Tooltip } from '@mui/material'
import * as Icon from "@_resources/icons"
import { useColorMode } from '@_data/index'

// Development helper: toggles color mode and RTL override. Remove it or hide it behind a flag in production.
const DevThemeToggle = () => {
  const { mode, toggleMode, rtlOverride, toggleRtlOverride } = useColorMode()
  const isRtl = rtlOverride ?? false

  return (
    <Stack direction="row" spacing={0.5}>
      <Tooltip title={`${mode === 'light' ? 'Dark' : 'Light'} mode`}>
        <IconButton onClick={toggleMode} size="small">
          {mode === 'light' ? <Icon.ThemeDark /> : <Icon.ThemeLight />}
        </IconButton>
      </Tooltip>
      <Tooltip title={`RTL ${rtlOverride === null ? '(by language)' : rtlOverride ? 'ON' : 'OFF'} → toggle`}>
        <IconButton onClick={toggleRtlOverride} size="small" color={rtlOverride !== null ? 'primary' : 'default'}>
          {isRtl ? <Icon.Ltr /> : <Icon.Rtl />}
        </IconButton>
      </Tooltip>
    </Stack>
  )
}

export default DevThemeToggle
