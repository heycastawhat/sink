package nz.joshp.sink.ui

import nz.joshp.sink.data.Todo
import org.junit.Assert.assertEquals
import org.junit.Test

class TodosStateTest {
    private val milk = Todo("Todo.md", 3, "- [ ] milk", "milk", "open")
    private val eggs = Todo("Todo.md", 4, "- [ ] eggs", "eggs", "open")

    @Test
    fun `a tick that fails goes back`() {
        val state = TodosState(open = listOf(milk, eggs), loaded = true)
        val ticked = state.ticked(milk, true)
        assertEquals(listOf("done", "open"), ticked.open.map { it.status })
        assertEquals(state, ticked.untick(milk))
    }

    @Test
    fun `ticking one todo doesn't get the next one in its note refused`() {
        val other = eggs.copy(path = "Shop.md", mtime = 5)
        val state = TodosState(open = listOf(milk.copy(mtime = 5), eggs.copy(mtime = 5), other))
        assertEquals(listOf(5L, null, 5L), state.ticked(state.open[0], true).open.map { it.mtime })
    }
}
